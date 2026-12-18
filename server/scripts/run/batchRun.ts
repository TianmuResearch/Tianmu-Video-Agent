/**
 * 批量跑 agent 轨迹（攒蒸馏语料用）。
 * 喂一份 case 清单，逐条**真跑**一轮完整对话（真调 generate_video / search_products 等工具），
 * 轨迹由 pi 的 SessionManager 自动落到 data/tenants/<tenant>/sessions/，跑完接 distill 导出。
 *
 * 走进程内的 /api/chat（不是直调 session.prompt）：视频后端档案、pick_script 候选、商品图的
 * [系统提示] 后缀都是在那个 handler 里拼的，绕过去产出的轨迹和线上分布就不一致了。
 *
 * ⚠️ 真花钱：一条出片 case 可能跑几分钟并产生真实生成费用。先用 --dry-run 看解析结果。
 *
 * 用法：
 *   npm -w server run batch -- --cases cases.jsonl --dry-run
 *   npm -w server run batch -- --cases cases.jsonl --tenant batch-0805 --concurrency 2
 *   npm -w server run batch -- --cases cases.jsonl --tenant batch-0805 --resume
 *   # 多轮：每轮末从助手回复的 ::ask 里随机挑一个选项当下一句，最多 5 轮（没 ::ask 就提前收）
 *   npm -w server run batch -- --cases cases.jsonl --tenant batch-0805 --turns 5 --seed 1
 *   # 跑完导出蒸馏对（flat-dir 分支）：
 *   npm -w server run distill -- --sessions data/tenants/batch-0805/sessions --out .pi/distill/batch-0805.jsonl
 *
 * 清单格式：
 *   .jsonl —— 每行 {"id","agent","prompt","image","scriptId"}，只有 prompt 必填
 *   .txt   —— 一行一条 prompt（# 开头与空行跳过），id 自动编号 case-001
 */
import "../../src/env.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { REPO_ROOT, tenantPaths } from "../../src/paths.js";

const argv = process.argv.slice(2);
const argVal = (name: string, def: string): string => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

// runId 用本地时间戳，同时当默认租户名与默认输出目录名——一批跑一个，事后好单独导出
const RUN_ID = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const CASES_ARG = argVal("--cases", "");
const TENANT = argVal("--tenant", `batch-${RUN_ID}`);
const DEFAULT_AGENT = argVal("--agent", "");
/** 并行 worker 数量，可按后端容量调整。 */
const CONCURRENCY = Math.max(1, Number(argVal("--concurrency", "2")) || 2);
/** 依次延迟启动 worker，减少同时提交的首批请求。 */
const STAGGER_MS = Math.max(0, Number(argVal("--stagger", "800")) || 0);
const TIMEOUT_MS = Math.max(1, Number(argVal("--timeout", "1800")) || 1800) * 1000;
// 相对路径按**仓库根**解析：npm -w server run batch 的 cwd 是 server/，按 cwd 解析会找错地方
const OUT_DIR = resolve(REPO_ROOT, argVal("--out", join(".pi", "batch", RUN_ID)));
const RESUME = argv.includes("--resume");
const DRY_RUN = argv.includes("--dry-run");
/**
 * 多轮：一轮跑完从助手回复里解析 `::ask` 选项，**随机挑一条当作用户的下一句**发回去，
 * 直到没有 `::ask` 或跑满 N 轮。默认 1 = 保持原来的单轮行为，不影响已有批跑脚本。
 * 选项文本原样发出，与线上一致（前端就是把选项文本当用户回复发的，见 agenthub 的提示词）。
 */
const MAX_TURNS = Math.max(1, Number(argVal("--turns", "1")) || 1);
/** 选项随机种子。同 seed + 同 case + 模型给出同样的选项 → 同样的选择，便于复跑对比 */
const SEED = Number(argVal("--seed", "0")) || 0;

/** 小 PRNG（mulberry32）：不用 Math.random，好让同一条 case 复跑时选择序列可复现 */
function rng(seedStr: string): () => number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    h = Math.imul(h ^ seedStr.charCodeAt(i), 16777619);
  }
  let a = (h + SEED) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 从 s[open]==='{' 起找配对的 '}'，跳过字符串内的花括号。
 * 与 `web/src/directives.ts` 的 matchBrace 同一套规则——`::compare` 的载荷里有嵌套对象，
 * 用 `\{[^{}]*\}` 那种正则会截断，这里必须同样做配对扫描。
 * （两边各一份是因为 web 与 server 之间没有共享包；改解析规则记得两处一起改。）
 */
function matchBrace(s: string, open: number): number {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

/** 从最后一条追问中读取选项，支持 ::ask 与 ask_card。 */
function parseAskOptions(text: string): string[] {
  let out: string[] = [];
  const pickStrings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
  const take = (raw: string) => {
    try {
      const opts = pickStrings((JSON.parse(raw) as { options?: unknown }).options);
      if (opts.length) out = opts;
    } catch {
      /* 载荷不是合法 JSON：当没有这条 */
    }
  };
  /** `button_horizontal` 的选项在 `buttons`（老协议字段名），载荷可能裹一层 data */
  const takeButtons = (raw: string) => {
    try {
      const d = JSON.parse(raw) as Record<string, unknown>;
      const inner = (d.data ?? d) as Record<string, unknown>;
      const opts = pickStrings(inner.buttons);
      if (opts.length) out = opts;
    } catch {
      /* 同上 */
    }
  };

  // ① 老协议 ::ask{...}
  const re = /::ask\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = matchBrace(text, open); // 载荷含嵌套 JSON，正则切不了
    if (close === -1) continue; // 被截断的半截指令，忽略
    take(text.slice(open, close + 1));
  }

  // 读取 ask_card 中纵向或横向排列的选项。
  const blk = /<<<JSON>?\s*(\{[\s\S]*?\})\s*JSON>>>/g;
  while ((m = blk.exec(text)) !== null) {
    const raw = m[1];
    if (raw.includes('"ask_card"')) take(raw);
    else if (raw.includes('"button_horizontal"')) takeButtons(raw);
  }
  return out;
}

/** 与 index.ts 的 MAX_IMAGE_CHARS 保持一致（data URI 字符串长度上限，约 12MB） */
const MAX_IMAGE_CHARS = 12 * 1024 * 1024;

interface Case {
  id: string;
  agent?: string;
  prompt: string;
  image?: string;
  scriptId?: string;

}

interface RunRecord {
  id: string;
  agent: string;
  tenant: string;
  sessionId: string;
  ok: boolean;
  ms: number;
  events: number;
  toolCalls: number;
  /** 实际跑了几轮（--turns 是上限，没 ::ask 就提前收） */
  turns: number;
  /** 本条轨迹中的模型自动重试次数。 */
  retries?: number;
  /** 每轮末从 ::ask 里挑中、当作下一句用户输入发出去的选项，按轮序 */
  picks?: string[];
  /** 模拟器每轮的决定：click / say / buy / end。不开 --simulate-user 时没有这个字段 */
  /**
   * 每轮的延迟（毫秒），按轮序。评测用。
   * - ttft：本轮发出 → **第一个正文 token**。刻意**不含 thinking**——用户看到的第一个字是正文，
   *   模型先想 30 秒再开口，体感就是等了 30 秒。`thinking` 事件与 `token` 事件是分开的，天然可分。
   * - total：本轮发出 → done。
   */
  latency?: Array<{ ttftMs: number | null; totalMs: number }>;
  error?: string;
  ts: string;
}

const MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/** 读清单：.jsonl 逐行 JSON，其余按纯文本一行一条 prompt */
function loadCases(file: string): Case[] {
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n").map((l) => l.trim());
  const jsonl = extname(file).toLowerCase() === ".jsonl";
  const out: Case[] = [];
  lines.forEach((line, i) => {
    if (!line || line.startsWith("#")) return;
    if (jsonl) {
      let j: Partial<Case>;
      try {
        j = JSON.parse(line);
      } catch (e) {
        throw new Error(`清单第 ${i + 1} 行不是合法 JSON：${(e as Error).message}`);
      }
      const prompt = String(j.prompt ?? "").trim();
      if (!prompt) throw new Error(`清单第 ${i + 1} 行缺 prompt`);
      out.push({
        id: String(j.id ?? `case-${String(out.length + 1).padStart(3, "0")}`),
        agent: j.agent ? String(j.agent) : undefined,
        prompt,
        image: j.image ? String(j.image) : undefined,
        scriptId: j.scriptId ? String(j.scriptId) : undefined,
      });
    } else {
      out.push({ id: `case-${String(out.length + 1).padStart(3, "0")}`, prompt: line });
    }
  });
  // id 撞车会让 sessionId 也撞车（system.txt 旁车互相覆盖），直接拦下
  const seen = new Set<string>();
  for (const c of out) {
    if (seen.has(c.id)) throw new Error(`清单里 id 重复：${c.id}`);
    seen.add(c.id);
  }
  return out;
}

/** 本地图片 → data URL（超限抛错，避免白发一次被服务端 413 打回） */
function imageToDataUrl(p: string): string {
  const abs = isAbsolute(p) ? p : resolve(REPO_ROOT, p);
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`图片不存在：${p}`);
  const mime = MIME[extname(abs).toLowerCase()];
  if (!mime) throw new Error(`不支持的图片格式：${basename(abs)}`);
  const url = `data:${mime};base64,${readFileSync(abs).toString("base64")}`;
  if (url.length > MAX_IMAGE_CHARS) {
    throw new Error(`图片过大（${(url.length / 1024 / 1024).toFixed(1)}MB > 12MB）：${basename(abs)}`);
  }
  return url;
}

/** 已跑成功过的 id（--resume 用）：读 runs.jsonl，只认 ok:true */
function doneIds(manifest: string): Set<string> {
  const set = new Set<string>();
  if (!existsSync(manifest)) return set;
  for (const line of readFileSync(manifest, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as RunRecord;
      if (r.ok && r.id) set.add(r.id);
    } catch {
      /* 坏行忽略，不该让断点续跑挂掉 */
    }
  }
  return set;
}

const fmt = (ms: number) => (ms / 1000).toFixed(0) + "s";

async function main() {
  if (!CASES_ARG) {
    console.error("缺 --cases <file>。用法见文件头注释。");
    process.exit(1);
  }
  const casesFile = resolve(REPO_ROOT, CASES_ARG);
  if (!existsSync(casesFile)) {
    console.error(`清单不存在：${casesFile}`);
    process.exit(1);
  }
  const all = loadCases(casesFile);
  if (!all.length) {
    console.error("清单里一条 case 都没有");
    process.exit(1);
  }


  const manifest = join(OUT_DIR, "runs.jsonl");
  const skip = RESUME ? doneIds(manifest) : new Set<string>();
  const cases = all.filter((c) => !skip.has(c.id));

  console.log(`[batch] 清单 ${casesFile}`);
  console.log(`[batch] 共 ${all.length} 条${skip.size ? `，--resume 跳过已成功 ${skip.size} 条` : ""}，待跑 ${cases.length} 条`);
  console.log(`[batch] 租户 ${TENANT} · 并发 ${CONCURRENCY} · 单条超时 ${TIMEOUT_MS / 1000}s · 错峰 ${STAGGER_MS}ms`);
  console.log(`[batch] 清单输出 ${manifest}`);

  if (DRY_RUN) {
    console.log("\n[dry-run] 只解析不发请求：");
    let bad = 0;
    for (const c of cases) {
      let img = "";
      if (c.image) {
        try {
          img = ` +图(${(imageToDataUrl(c.image).length / 1024 / 1024).toFixed(1)}MB)`;
        } catch (e) {
          img = ` ⚠ ${(e as Error).message}`;
          bad++;
        }
      }
      const agent = c.agent || DEFAULT_AGENT || "默认体";
      const script = c.scriptId ? ` [剧本 ${c.scriptId}]` : "";
      console.log(`  ${c.id} (${agent})${script}${img}  ${c.prompt.slice(0, 40)}${c.prompt.length > 40 ? "…" : ""}`);
    }
    console.log(`\n[dry-run] ${cases.length} 条可跑${bad ? `，${bad} 条图片有问题` : ""}。未发起任何请求、未产生费用。`);
    process.exit(bad ? 1 : 0);
  }

  // 真跑才建输出目录：dry-run 不该在磁盘上留任何痕迹
  mkdirSync(OUT_DIR, { recursive: true });

  // ⚠️ 必须**动态** import，且在设完 TIANMU_NO_LISTEN 之后：ESM 静态 import 会被提升到所有语句之前，
  // 那样 index 早已执行完、端口也监听上了（同 testAttach.ts 的坑）。
  process.env.TIANMU_NO_LISTEN = "1";
  const { app, dropSession } = await import("../../src/index.js");

  let done = 0;
  let pass = 0;
  let fail = 0;
  const cursor = { i: 0 };

  async function runOne(c: Case): Promise<RunRecord> {
    const agent = c.agent || DEFAULT_AGENT || "";
    const sessionId = `${RUN_ID}-${c.id}`;
    const t0 = Date.now();
    const rec: RunRecord = {
      id: c.id,
      agent: agent || "默认体",
      tenant: TENANT,
      sessionId,
      ok: false,
      ms: 0,
      events: 0,
      toolCalls: 0,
      turns: 0,
      ts: new Date().toISOString(),
    };

    // 长条安静太久像挂了：每 30s 报一次活口
    const tick = setInterval(
      () => console.log(`      … ${c.id} 仍在跑（第 ${rec.turns} 轮，${fmt(Date.now() - t0)}）`),
      30_000,
    );
    const ac = new AbortController();
    // 超时是**整条 case** 的（含所有轮次），不是每轮的
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);

    /** 发一轮并消费完 SSE，返回助手这轮吐出的完整文本（含 ::ask 等指令原文） */
    const latency: NonNullable<RunRecord["latency"]> = [];
    /** itemId → 标题，从工具返回里攒。卡片协议只有 id，模拟用户光看 id 没法做选择 */

    // 模拟用户自带的订单在**建会话之前**灌进去：会话级覆盖表按 sessionId 存，
    // 与批跑同进程，不用改 /api/chat（见 tools/mockOrders.ts）

    const sendTurn = async (message: string, first: boolean): Promise<string> => {
      const turnT0 = Date.now();
      let firstTokenAt: number | null = null;
      const body: Record<string, unknown> = { sessionId, message };
      if (agent) body.agentId = agent;
      // 首轮才带剧本与图片：后续轮次是同一会话的追问，重复塞图会把上下文撑爆
      if (first && c.scriptId) body.scriptId = c.scriptId;
      if (first && c.image) body.imageDataUrl = imageToDataUrl(c.image); // 抛错=本条失败，不发请求

      const res = await app.request("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Dev-User": TENANT },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      if (!res.ok) {
        const t = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status} ${t.slice(0, 200)}`);
      }

      // 消费 SSE 到本轮结束。注意：HTTP 200 不代表这轮成功——模型级失败是由 agent_end
      // 映射成 {type:"error"} 事件推出来的（server/src/sse.ts:123-131），只能从事件流里判。
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let errMsgFromStream = "";
      let ended = false;
      let text = "";
      while (!ended) {
        const { value, done: eof } = await reader.read();
        if (eof) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) !== -1) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const d = chunk.split("\n").find((l) => l.startsWith("data:"))?.slice(5).trim();
          if (!d) continue;
          let ev: { type?: string; message?: string; tool?: string; text?: string; id?: string; resultText?: string };
          try {
            ev = JSON.parse(d);
          } catch {
            continue;
          }
          if (ev.type === "ping" || ev.type === "session") continue;
          rec.events++;
          if (ev.type === "tool_start") rec.toolCalls++;
          // 攒助手正文：::ask 就藏在这里面（前端渲染时才把指令抠掉，事件流里是原文）
          if (ev.type === "token" && typeof ev.text === "string") {
            if (firstTokenAt === null && ev.text.length) firstTokenAt = Date.now();
            // 模型自动重试的行内提示（sse.ts 的 auto_retry_start）。它是 UI 提示、不是模型输出，
            // 也不进轨迹 .jsonl（导出训练语料的源），所以这里只计数、不改 text。
            if (ev.text.includes("模型请求失败") && ev.text.includes("正在重试")) {
              rec.retries = (rec.retries ?? 0) + 1;
            }
            text += ev.text;
          }
          // 只有不带工具 id 的 error 表示整轮失败。
          if (ev.type === "error" && !ev.id && !errMsgFromStream) errMsgFromStream = ev.message ?? "未知错误";
          // 单个工具的错误不会终止本轮事件流。
          if (ev.type === "done" || (ev.type === "error" && !ev.id)) {
            ended = true;
            break;
          }
        }
      }
      await reader.cancel().catch(() => {});

      latency.push({
        ttftMs: firstTokenAt === null ? null : firstTokenAt - turnT0,
        totalMs: Date.now() - turnT0,
      });
      if (errMsgFromStream) throw new Error(errMsgFromStream);
      if (!ended) throw new Error("流提前结束，没等到 done/error");
      return text;
    };

    try {
      const pick = rng(c.id);
      const picks: string[] = [];
      let message = c.prompt;
      for (let turn = 1; turn <= MAX_TURNS; turn++) {
        const text = await sendTurn(message, turn === 1);
        rec.turns = turn;
        if (turn >= MAX_TURNS) break;
        const options = parseAskOptions(text);
        if (!options.length) break;
        message = options[Math.floor(pick() * options.length)];
        picks.push(message);
      }
      if (picks.length) rec.picks = picks;
      if (latency.length) rec.latency = latency;
      rec.ok = true;
    } catch (e) {
      rec.error = ac.signal.aborted ? `超时（>${TIMEOUT_MS / 1000}s）` : ((e as Error)?.message ?? String(e));
    } finally {
      clearInterval(tick);
      clearTimeout(timer);
      // 会话连同完整历史与图片常驻内存，批跑必须逐条释放，否则几十条就吃掉数 GB
      dropSession(sessionId);
      rec.ms = Date.now() - t0;
    }
    return rec;
  }

  async function worker(slot: number) {
    // 错峰入场：只延迟**开工**，之后各 worker 自然按各自节奏走，不再需要节流
    if (STAGGER_MS > 0 && slot > 0) await new Promise((r) => setTimeout(r, slot * STAGGER_MS));
    while (cursor.i < cases.length) {
      const c = cases[cursor.i++];
      const rec = await runOne(c);
      appendFileSync(manifest, JSON.stringify(rec) + "\n", "utf8");
      done++;
      if (rec.ok) {
        pass++;
        console.log(
          `[${done}/${cases.length}] ✓ ${rec.id} (${rec.agent}) ${fmt(rec.ms)} · ${rec.turns} 轮 · ${rec.events} 事件 · ${rec.toolCalls} 次工具` + (rec.retries ? ` · ⚠️ ${rec.retries} 次重试` : ""),
        );
      } else {
        fail++;
        console.log(`[${done}/${cases.length}] ✗ ${rec.id} (${rec.agent}) ${fmt(rec.ms)} — ${rec.error}`);
      }
    }
  }

  console.log("");
  const t0 = Date.now();
  const workers = Math.min(CONCURRENCY, cases.length);
  if (STAGGER_MS > 0 && workers > 1) {
    console.log(`[batch] 错峰入场：每 ${STAGGER_MS}ms 放一个，${workers} 个 worker 用时 ${((workers - 1) * STAGGER_MS / 1000).toFixed(0)}s 铺开`);
  }
  await Promise.all(Array.from({ length: workers }, (_, i) => worker(i)));

  console.log(`\n结果：${pass} 成功，${fail} 失败（用时 ${fmt(Date.now() - t0)}）`);
  // 用 tenantPaths 而不是拼字符串：数据根可由 TIANMU_DATA_DIR 覆盖，硬拼会给出错误的提示路径
  const sessionsDir = tenantPaths(TENANT).sessions;
  console.log(`轨迹：${sessionsDir}`);
  console.log(
    `导出：npm -w server run distill -- --sessions ${sessionsDir} --out .pi/distill/${TENANT}.jsonl`,
  );
  // 进程里可能还挂着 provider 的定时器/连接，显式退出
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
