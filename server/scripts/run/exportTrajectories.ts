/**
 * 轨迹导出器（蒸馏用）。
 * 读 .pi/sessions/*.jsonl（SessionManager.create 落盘的会话轨迹），
 * 把每个会话拆成蒸馏对：{messages: 上文, completion: 该次 assistant 输出}，写成一份 JSONL。
 *
 * 用法：
 *   npm -w server run distill                 # 默认 .pi/sessions → .pi/distill/trajectories.jsonl
 *   npm -w server run distill -- --thinking   # 保留 assistant 的 thinking
 *   npm -w server run distill -- --sessions <dir> --out <file>
 *   # 只导清单里跑成功的那次（失败重跑会留下多份半截轨迹，不过滤会混进语料）：
 *   npm -w server run distill -- --sessions <dir> --runs a/runs.jsonl,b/runs.jsonl --out <file>
 *   # ms-swift 标准格式（整段对话一条，含 tool_call/tool_response 与 tools 字段，体积小一个量级）：
 *   npm -w server run distill -- --sessions <dir> --format swift --out <file>
 *
 * 注意：会话文件不含"系统提示"（它是运行时资源，非消息条目）。蒸馏时如需系统提示，
 *      统一前置 .pi/agenthub/aigc-agent/system.md 即可（每轮的后端提示已并入 user 消息文本，已被导出）。
 */
// 必须先加载 .env：默认的 --sessions 取自 dataDir()，它读 TIANMU_DATA_DIR。
// 本脚本原来不 import env，配了数据根也会静默用默认值、导出到空目录。
import "../../src/env.js";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dataDir } from "../../src/paths.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");

const argv = process.argv.slice(2);
const argVal = (name: string, def: string): string => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
// 默认遍历所有租户：data/tenants/<tenant>/sessions；--sessions 可指向单个 sessions 目录。
// 相对路径一律按**仓库根**解析：npm -w server run distill 的 cwd 是 server/，
// 按 cwd 解析会把 data/tenants 找成 server/data/tenants（不存在）。绝对路径不受影响。
const ROOT = resolve(REPO_ROOT, argVal("--sessions", join(dataDir(), "tenants")));
const OUT = resolve(REPO_ROOT, argVal("--out", join(".pi", "distill", "trajectories.jsonl")));

/**
 * 模型偶尔会把**工具调用的包装标记原样吐进正文**，产出一条只有标记、没有任何话的
 * assistant 消息。它是多出来的一条：同一轮的工具照常执行、正常回复紧跟在它后面，
 * 所以**只丢这一条，不要丢整轮**。
 *
 * 判据：剥掉包装结构后剩不下几个字 → 这条消息没有面向用户的内容。
 * 不用「含不含标记」判，因为正常回复里也可能顺带提到标记文本。
 *
 * ⚠️ 这类脏消息混在语料里有两重危害：进训练集是教模型输出标记；
 * 进统计口径会让「每轮几条消息」「文案字数」这些指标全部失真。
 */
const WRAPPER_MARK = /[<＜]\s*[|｜]\s*[A-Z]{3,6}\s*[|｜]/;
/**
 * 截掉从第一个包装标记起的全部内容。
 *
 * ⚠️ 不要试图「把标记一个个删掉、留下中间的文字」——参数值和闭标签会残留，
 * 凑够字数就把脏消息判成了正常（第一版就栽在这）。标记一旦开始后面整段都是它，直接截断。
 */
function stripWrapper(text: string): string {
  const m = WRAPPER_MARK.exec(text);
  return m ? text.slice(0, m.index).trim() : text;
}
/**
 * 截完什么都不剩 → 这条没有面向用户的内容，丢掉。
 * **截断保留而不是整条丢弃**：模型可能先说了一句正常的话再漏标记，那句话不该跟着丢。
 */
function isWrapperOnly(text: string): boolean {
  return WRAPPER_MARK.test(text) && stripWrapper(text).length < 5;
}
const KEEP_THINKING = argv.includes("--thinking");
/**
 * 工具调用**之前**那段正文的收尾清洗。
 *
 * 模型常把这段写成「……按这个思路给你挑几款：」——冒号是在给下文（工具结果）作引子。
 * 但训练语料里这段的下一条是 `tool_call`，冒号后面永远不会跟正文，学到的就是
 * 「话说一半就调工具」。破折号、省略号、顿号同理。
 *
 * 冒号/省略号/顿号/逗号 → 句号（陈述收住）；破折号 → `~`（保留那种「接着往下看」的语气，
 * 换成句号会显得生硬）。末尾若泄露了 `toolcall:` / `order_search:` 这类脚手架标记，
 * 整行删掉——那是模型把工具名当正文吐了出来，留着会教它输出伪工具调用。
 */
const LEAKED_CALL_LINE = /(?:^|\n)[ \t]*(?:tool_?calls?|函数调用|调用工具|[a-z][\w-]*(?:_query|_search|-v\d|search))[ \t]*[:：][ \t]*$/i;
/**
 * 整块的伪工具调用：模型把 `<tool_call>{…}</tool_call>` 或裸 ```json{"tool":…}``` 当正文吐出来。
 * 真正的调用走 `tool_call` 角色，这种块留在正文里会教模型输出「假装在调工具」的文本。
 * 只切**结尾**那一段：中间出现的（少见）可能是在给用户解释，切掉反而破坏语义。
 * ⚠️ 不能顺手清 `<<<JSON …>>>`——那是新版 GUI 卡片协议，是模型该产出的正文。
 */
const LEAKED_CALL_BLOCK = /(?:\n\s*)?(?:```[a-z]*\s*)?<?tool_call>?[\s\S]*$/i;
/**
 * 正文里出现 `<tool_call>` 或 `<think>` ⇒ **整条会话丢弃**，不是切掉了事。
 *
 * 这两个标记出现在**正文**（text 片段）里，说明模型把结构化通道的东西写成了文本：
 * `<tool_call>` 是它以为自己在调工具、实际空转了一轮（见 sim-0797：parts 里只有 text
 * 没有 toolCall，后续内容却建立在「我已经搜过了」的假设上）；`<think>` 是思考没走
 * thinking 片段而漏进了正文。两者都意味着这条轨迹的后半段是**在错误前提上继续的**，
 * 只切标记会留下语义断裂的样本，不如整条不要。
 *
 * ⚠️ 必须在**模型原始 text** 上判，不能在拼装后的内容上判——`--thinking` 模式下
 * 导出器自己会往 content 里加 `<think>` 块（见 THINK_OPEN），在成品上判会全军覆没。
 */
const BODY_LEAK = /<tool_call>|<\/?think>/i;

/** 只切伪调用块，不动标点。给「不带真工具调用」的轮次用 */
function stripLeakedCallBlock(text: string): string {
  const blk = LEAKED_CALL_BLOCK.exec(text);
  return blk && blk.index > 0 ? text.slice(0, blk.index).replace(/\s+$/, "") : text;
}

function tidyBeforeToolCall(text: string): string {
  let t = stripLeakedCallBlock(text.replace(/[ \t]+$/g, ""));
  for (;;) {
    const m = LEAKED_CALL_LINE.exec(t);
    if (!m) break;
    t = t.slice(0, m.index).replace(/\s+$/, "");
  }
  t = t.replace(/\s+$/, "");
  if (!t) return t;
  if (/[—－–]+$/.test(t)) return t.replace(/[—－–\s]+$/, "") + "~";
  if (/[：:…、，,]+$/.test(t)) return t.replace(/[：:…、，,\s]+$/, "") + "。";
  return t;
}

/** 以 ms-swift 格式为每段对话输出一条记录，避免重复写入每轮的上下文。 */
const FORMAT = argVal("--format", "pairs");

/**
 * `--think-level <标签>`：给每条记录打「思考档位」标签，用来训练**可控推理长度**的模型。
 *
 * 做法是往 system 里追加一行 `思考档位：<标签>`，同时把 assistant 的思考包成
 * <think>…</think> 块。标签是 无/none/off 时出**空的** think 块、丢掉真实思考。
 *
 * 两个关键点，做错了这批数据就白造：
 *
 * ① **必须有控制信号**。两档数据直接混而不告诉模型每条是哪档，它学到的是
 *    "随机决定要不要思考"，推理时你也控制不了。标签就是那个信号。
 * ② **空档也要出 think 块**，不能整段省略。否则两档是两套输出语法，模型得同时
 *    学两种结构，推理时容易串档、漏标签。Qwen3 的 no_think 模式就是留空块。
 *
 * 用法（同一批 query 各导一份，再合并打散——同 query 跨档对照才是控制力的来源）：
 *   npm -w server run distill -- … --format swift --think-level 有 --out think.jsonl
 *   npm -w server run distill -- … --format swift --think-level 无 --out nothink.jsonl
 *
 * ⚠️ <think></think> 这对分隔符要跟**目标底座模型的 chat template 对齐**，
 *    不同底座用的标记不一样。改下面两个常量即可。
 */
const THINK_LEVEL = argVal("--think-level", "");
const NO_THINK = /^(无|none|off|no)$/i.test(THINK_LEVEL);
const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";

/** 从指定的运行清单中选取成功会话，跳过失败重试产生的轨迹。 */
const RUNS_ARG = argVal("--runs", "");
const ONLY_SESSIONS: Set<string> | null = (() => {
  if (!RUNS_ARG) return null;
  const set = new Set<string>();
  for (const p of RUNS_ARG.split(",").map((s) => s.trim()).filter(Boolean)) {
    const abs = resolve(REPO_ROOT, p);
    if (!existsSync(abs)) throw new Error(`--runs 指向的清单不存在：${p}`);
    for (const line of readFileSync(abs, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as { ok?: boolean; sessionId?: string };
        if (r.ok && r.sessionId) set.add(r.sessionId);
      } catch {
        /* 坏行忽略 */
      }
    }
  }
  if (!set.size) throw new Error("--runs 里没有任何成功记录，导出会是空的——先确认清单路径");
  return set;
})();

type Part = { type: string; text?: string; thinking?: string; [k: string]: unknown };
type Msg = { role: string; content: Part[] | string; timestamp?: number };

let sanitized = 0;
/** 移除无法按 UTF-8 编码的孤立代理项和不适合训练文本的控制字符。 */
function sanitize(s: string): string {
  const out = s
    // 落单的高位/低位代理项（前后没有配对的那半个）→ 丢掉
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, "")
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    // C0/C1 控制字符，保留 \t \n \r
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    // 零宽空格 / 零宽非连接符 / BOM → 删。
    // U+200D 是 emoji ZWJ 连接符，删了会把合法表情（如 👩‍🦱）拆散，必须保留。
    .replace(/[\u200B\u200C\uFEFF]/g, "")
    // 不间断空格 → 普通空格；行/段分隔符 → 换行
    .replace(/\u00A0/g, " ")
    .replace(/[\u2028\u2029]/g, "\n");
  if (out !== s) sanitized++;
  return out;
}

/** 清洗消息：按需去 thinking / thinkingSignature；附 text 便利字段 */
function clean(msg: Msg): { role: string; content: Part[]; text: string } {
  const content = Array.isArray(msg.content)
    ? msg.content
    : [{ type: "text", text: String(msg.content ?? "") }];
  const kept = content
    .filter((p) => KEEP_THINKING || p.type !== "thinking")
    .map((p) => {
      const { thinkingSignature, ...rest } = p as Record<string, unknown>;
      const q = rest as Part;
      if (typeof q.text === "string") q.text = sanitize(q.text);
      return q;
    });
  const text = kept
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
  return { role: msg.role, content: kept, text };
}

/** 收集 {tenant, sessions目录}：优先 data/tenants/<t>/sessions；兜底把 ROOT 当扁平 sessions 目录 */
function collectDirs(): { tenant: string; dir: string }[] {
  if (!existsSync(ROOT)) return [];
  const out: { tenant: string; dir: string }[] = [];
  for (const name of readdirSync(ROOT)) {
    const d = join(ROOT, name, "sessions");
    if (existsSync(d)) out.push({ tenant: name, dir: d });
  }
  if (!out.length && readdirSync(ROOT).some((f) => f.endsWith(".jsonl"))) {
    out.push({ tenant: "?", dir: ROOT }); // --sessions 直接指向单目录
  }
  return out;
}

function main() {
  const dirs = collectDirs();
  if (!dirs.length) {
    console.error(`没找到会话目录（${ROOT}）。还没产生轨迹？先跑几轮对话。`);
    process.exit(1);
  }
  mkdirSync(dirname(OUT), { recursive: true });

  let pairs = 0;
  let toolCallPairs = 0;
  let withSystem = 0;
  let withTools = 0;
  let skipped = 0;
  let dropped = 0;
  let truncated = 0;
  let wrapperOnly = 0;
  let wrapperTrimmed = 0;
  let thinkKept = 0;
  let leaked = 0;   // 正文混入 <tool_call>/<think> 而整条丢弃的数量
  let fileCount = 0;
  const perModel: Record<string, number> = {};
  const perTenant: Record<string, number> = {};
  // 逐条写出，避免长轨迹占满内存。
  const fd = openSync(OUT, "w");
  const write = (line: string) => writeSync(fd, line + "\n", null, "utf8");

  for (const { tenant, dir } of dirs) {
    // 排掉 .events.jsonl（那是 UI 断线重放用的事件流，不含模型消息，只会虚增"会话文件"计数）
    const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl") && !f.endsWith(".events.jsonl"));
    for (const file of files) {
      fileCount++;
      const lines = readFileSync(join(dir, file), "utf8").trim().split("\n").filter(Boolean);
      let sessionId = file;
      let model = "?";
      const msgs: Msg[] = [];
      // 先记在文件局部，等这条轨迹通过白名单再计入总数——否则会把被跳过的轨迹里的
      // 剔除数也算进来，报出一个跟产物对不上的数字。
      let fileDropped = 0;
      for (const line of lines) {
        let j: any;
        try {
          j = JSON.parse(line);
        } catch {
          continue;
        }
        if (j.type === "session") sessionId = j.id ?? sessionId;
        else if (j.type === "model_change") model = `${j.provider}/${j.modelId}`;
        else if (j.type === "message" && j.message?.role) {
          // 模型侧报错（429 过载、超时…）会落一条 `stopReason:"error"` 且 content 为空的
          // assistant 消息。pairs 格式是"每条 assistant 出一对"，不挡就会产出 completion
          // 为空的训练样本——等于教模型该说话时输出空。整条轨迹仍然可用：出错的那一轮
          // 后面通常紧跟着重试成功的正常回复，丢掉这条空的即可，不必废掉整条。
          const mm = j.message as Msg & { stopReason?: string };
          const parts = Array.isArray(mm.content) ? (mm.content as Part[]) : [];
          const barren =
            mm.role === "assistant" &&
            mm.stopReason === "error" &&
            !parts.some(
              (p) =>
                (p.type === "text" && String(p.text ?? "").trim()) ||
                p.type === "toolCall" ||
                p.type === "tool_use" ||
                p.type === "tool_call",
            );
          if (barren) fileDropped++;
          else msgs.push(mm as Msg);
        }
      }
      // 白名单过滤要放在**读出 sessionId 之后**：文件名带时间戳前缀
      // （`<落盘时刻>Z_<sessionId>.jsonl`），跟 sessionId 不是一回事，按文件名匹配会全部漏掉。
      if (ONLY_SESSIONS && !ONLY_SESSIONS.has(sessionId)) {
        skipped++;
        continue;
      }
      dropped += fileDropped;
      // 系统提示 sidecar（<convId>.system.txt）→ 前置为 system 消息，补全模型实际输入
      const spFile = join(dir, `${sessionId}.system.txt`);
      const sysMsg = existsSync(spFile)
        ? { role: "system", content: [{ type: "text", text: readFileSync(spFile, "utf8") }] as Part[] }
        : undefined;
      if (sysMsg) withSystem++;
      // 工具定义 sidecar（<convId>.tools.json）。工具**不在**系统提示里——它们走 API 原生
      // tool-calling 参数，所以会话 JSONL 只有 toolCall 的 name/arguments、没有 schema。
      // 不带上它，语料就是"凭空喊出工具名"，训不出"看着定义选工具"。
      const toolsFile = join(dir, `${sessionId}.tools.json`);
      let tools: unknown[] | undefined;
      if (existsSync(toolsFile)) {
        try {
          const parsed = JSON.parse(readFileSync(toolsFile, "utf8"));
          if (Array.isArray(parsed) && parsed.length) {
            tools = parsed;
            withTools++;
          }
        } catch {
          /* 坏的 sidecar 当没有，不要因此丢掉整个会话 */
        }
      }
      if (FORMAT === "swift") {
        // ms-swift 标准格式：整段对话一条记录
        const out: Array<{ role: string; content: string }> = [];
        let bodyLeak = false;
        if (sysMsg) {
          const sys = clean(sysMsg as Msg).text;
          // 控制信号放 system：这条记录属于哪个思考档位
          out.push({ role: "system", content: THINK_LEVEL ? `${sys}\n\n思考档位：${THINK_LEVEL}` : sys });
        }
        for (const m of msgs) {
          const parts = Array.isArray(m.content) ? (m.content as Part[]) : [];
          const text = sanitize(
            parts
              .filter((p) => p.type === "text" && typeof p.text === "string")
              .map((p) => p.text as string)
              .join("\n"),
          );
          if (m.role === "toolResult") {
            // 工具返回 → tool_response
            if (text) out.push({ role: "tool_response", content: text });
            continue;
          }
          if (m.role === "assistant") {
            if (BODY_LEAK.test(text)) bodyLeak = true;
            // 思考存在 `p.type === "thinking"` 的 **thinking** 字段里，不是 text。
            // 上面那段只挑 text，所以 --thinking 对 swift 格式一直是静默失效的
            // （日志还照打"thinking：保留"）。要拿思考必须单独抽。
            let block = "";
            if (THINK_LEVEL) {
              const think = NO_THINK
                ? ""
                : sanitize(
                    parts
                      .filter((p) => p.type === "thinking" && typeof p.thinking === "string")
                      .map((p) => p.thinking as string)
                      .join("\n"),
                  ).trim();
              // 没思考内容时也出空块——两档必须是同一套输出语法（见 THINK_LEVEL 抬头）
              block = think
                ? `${THINK_OPEN}\n${think}\n${THINK_CLOSE}\n\n`
                : `${THINK_OPEN}\n\n${THINK_CLOSE}\n\n`;
              if (!NO_THINK && think) thinkKept++;
            }
            // 纯工具调用轮也要带上思考块：这一轮的推理正是"为什么这么搜"，
            // 丢了就训不出"想清楚再调工具"。所以判据是 block 或 text 有其一。
            /**
             * 伪工具调用块**任何一轮都要切**：见过整轮回复就是三个 `<tool_call>{…}</tool_call>`、
             * 后面直接跟下一条 user 的样本——模型这轮压根没真调工具，只输出了「假装在调」的文本。
             * 只在「工具调用前」清就够不着它。
             *
             * 标点收尾则只在带工具调用的轮次做：普通回复以冒号结尾（后面跟卡片）是正常的。
             */
            const hasCall = parts.some(
              (p) => p.type === "toolCall" || p.type === "tool_use" || p.type === "tool_call",
            );
            const body = hasCall ? tidyBeforeToolCall(text) : stripLeakedCallBlock(text);
            if (block || body.trim()) out.push({ role: "assistant", content: block + body });
            for (const p of parts) {
              if (p.type !== "toolCall" && p.type !== "tool_use" && p.type !== "tool_call") continue;
              out.push({
                role: "tool_call",
                // 工具入参也过一遍：搜索词可能是从脏网页正文里抄来的
                content: sanitize(
                  JSON.stringify({ name: (p as any).name, arguments: (p as any).arguments ?? {} }),
                ),
              });
            }
            continue;
          }
          if (text) out.push({ role: m.role, content: text });
        }
        // 轨迹可能停在工具调用之后（跑批到轮次上限、或中途结束），尾部就是一串
        // tool_call/tool_response 没有收口的正文。这种样本会教模型"调完工具就闭嘴"，
        // 把尾巴削到最后一条 assistant 正文为止；削完没内容就整条不要。
        // 判据是「有正文的 assistant」而不是「任意 assistant」：带思考档位导出时，
        // 纯工具调用轮也会产出一条只含 <think> 块的 assistant，按角色削会停在
        // "想完就结束"上——比原来的"调完工具就闭嘴"还糟。
        if (bodyLeak) {
          leaked++;
          continue; // 正文混入 <tool_call>/<think>：整条丢弃
        }
        const hasReply = (x: { role: string; content: string }) =>
          x.role === "assistant" && x.content.replace(/<think>[\s\S]*?<\/think>/g, "").trim().length > 0;
        while (out.length && !hasReply(out[out.length - 1])) out.pop();
        if (!out.some(hasReply)) {
          truncated++;
          continue;
        }
        // tools 按 swift 要求是**字符串**，且是 OpenAI function 形状（我们的旁车只存了裸定义，这里包一层）
        const rec: Record<string, unknown> = { messages: out };
        if (tools) {
          rec.tools = JSON.stringify(
            (tools as Array<{ name: string; description: string; parameters: unknown }>).map((t) => ({
              type: "function",
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
          );
        }
        write(JSON.stringify(rec));
        pairs++;
        if (out.some((m) => m.role === "tool_call")) toolCallPairs++;
        perModel[model] = (perModel[model] ?? 0) + 1;
        perTenant[tenant] = (perTenant[tenant] ?? 0) + 1;
        continue;
      }
      // 每个 assistant 消息 → 一对（上文 = 系统提示 + 它之前的所有消息）
      for (let i = 0; i < msgs.length; i++) {
        if (msgs[i].role !== "assistant") continue;
        const completion = clean(msgs[i]);
        // 只有工具调用包装标记、没有正文的脏消息：丢这一条（正常回复是它后面那条）
        if (isWrapperOnly(completion.text)) {
          wrapperOnly++;
          continue;
        }
        // 前面有正常内容、后面漏了标记：截掉标记那段再进语料，别把标记喂给模型
        if (WRAPPER_MARK.test(completion.text)) {
          completion.text = stripWrapper(completion.text);
          wrapperTrimmed++;
        }
        // 既没正文也没工具调用的 assistant → 空样本，跳过（上面按 stopReason 挡掉了大部分，
        // 但偶有正常 stopReason 却内容为空的，这里兜底）
        if (
          !completion.text.trim() &&
          !completion.content.some(
            (p) => p.type === "toolCall" || p.type === "tool_use" || p.type === "tool_call",
          )
        ) {
          truncated++;
          continue;
        }
        const ctxMsgs = [...(sysMsg ? [clean(sysMsg as Msg)] : []), ...msgs.slice(0, i).map(clean)];
        // pi 落盘的 part 类型是 `toolCall`；tool_use/tool_call 是别家格式，一并认，
        // 否则这个字段恒为 false、"含工具调用" 统计恒为 0。
        const hasTool = (Array.isArray(msgs[i].content) ? (msgs[i].content as Part[]) : []).some(
          (p) => p.type === "toolCall" || p.type === "tool_use" || p.type === "tool_call",
        );
        write(
          JSON.stringify({ tenant, session: sessionId, model, file, index: i, ...(tools ? { tools } : {}), messages: ctxMsgs, completion, hasToolCall: hasTool }),
        );
        pairs++;
        if (hasTool) toolCallPairs++;
        perModel[model] = (perModel[model] ?? 0) + 1;
        perTenant[tenant] = (perTenant[tenant] ?? 0) + 1;
      }
    }
  }

  closeSync(fd);
  console.log(`✅ 导出完成`);
  console.log(`  租户：${dirs.length}　会话文件：${fileCount}（含系统提示 sidecar ${withSystem} 个 · 含工具定义 sidecar ${withTools} 个）`);
  if (ONLY_SESSIONS) {
    console.log(`  白名单：清单里成功会话 ${ONLY_SESSIONS.size} 个 · 跳过不在清单里的轨迹 ${skipped} 个`);
  }
  if (sanitized) console.log(`  清洗含非法/不可见字符的文本片段 ${sanitized} 处`);
  if (dropped) console.log(`  剔除模型报错产生的空 assistant 消息 ${dropped} 条`);
  if (leaked) console.log(`  正文混入 <tool_call>/<think> 而整条丢弃：${leaked} 条`);
  if (wrapperOnly || wrapperTrimmed)
    console.log(`  工具调用包装标记漏进正文：整条剔除 ${wrapperOnly} 条、截断保留 ${wrapperTrimmed} 条`);
  if (truncated)
    console.log(`  剔除停在工具调用、没有收尾正文的${FORMAT === "swift" ? "会话" : "样本"} ${truncated} 条`);
  console.log(`  ${FORMAT === "swift" ? "会话记录" : "蒸馏对"}：${pairs}（含工具调用 ${toolCallPairs}）`);
  console.log(`  按租户：${JSON.stringify(perTenant)}`);
  console.log(`  按模型：${JSON.stringify(perModel)}`);
  if (THINK_LEVEL) {
    console.log(`  思考档位：${THINK_LEVEL}（system 里已追加控制行）· 带思考内容的 assistant ${thinkKept} 条`);
  } else {
    // ⚠️ --thinking 只对 pairs 格式有效。swift 分支要拿思考必须走 --think-level，
    //    否则这里的"保留"是句空话（历史上就这么静默失效过）。
    console.log(`  thinking：${KEEP_THINKING ? (FORMAT === "swift" ? "⚠️ swift 格式请改用 --think-level" : "保留") : "已剔除"}`);
  }
  console.log(`  输出：${OUT}`);
}

main();
