/**
 * 离线自检「断线重新挂载」（不花钱、不需要 LLM）：
 *   1. eventLog 的序号推导 / 发布订阅 / in-flight 标记
 *   2. GET /api/session/:id/attach 真实 HTTP：回放已落盘记录 → 无在跑 turn 时发 end 收流
 *   3. attach 挂着时，新落盘的事件能实时推给已连接的客户端
 * 用法：npm -w server run test:attach
 */
import "../../src/env.js";
import { rmSync } from "node:fs";
import { tenantPaths } from "../../src/paths.js";
import {
  isTurnInFlight,
  logEvent,
  logTurnStart,
  markTurnInFlight,
  readRecords,
  subscribeSession,
  type LogRecord,
} from "../../src/eventLog.js";

const TENANT = `probe-attach-${Math.random().toString(36).slice(2, 8)}`;
const SESSION = "conv-1";

// ⚠️ 必须**动态** import：ESM 的静态 import 会被提升到所有语句之前，
// 写成 `process.env.X=1; import {app} from ...` 时 index 早已执行完、端口也监听上了。
process.env.TIANMU_NO_LISTEN = "1"; // 只装配 app、不监听端口
const { app } = await import("../../src/index.js");


let pass = 0;
let fail = 0;
const ok = (n: string) => (pass++, console.log(`  ✓ ${n}`));
const bad = (n: string, m: string) => (fail++, console.log(`  ✗ ${n} — ${m}`));
const eq = (n: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  g === w ? ok(n) : bad(n, `got ${g} want ${w}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log("[1] eventLog：落盘顺序 / 序号 / 订阅 / in-flight");
  logTurnStart(TENANT, SESSION, "你好", 1);
  logEvent(TENANT, SESSION, { type: "token", text: "嗨" });
  logEvent(TENANT, SESSION, { type: "done" });

  const recs = readRecords(TENANT, SESSION);
  eq("readRecords 保留 turn/ev 交错顺序", recs.map((r) => r.t), ["turn", "ev", "ev"]);

  // 订阅后新写入的记录：seq 应接着已有行数（3 行 → 下一条 seq=3）
  const got: Array<{ seq: number; rec: LogRecord }> = [];
  const off = subscribeSession(TENANT, SESSION, (seq, rec) => got.push({ seq, rec }));
  logTurnStart(TENANT, SESSION, "再来一条", 2);
  logEvent(TENANT, SESSION, { type: "token", text: "好" });
  off();
  logEvent(TENANT, SESSION, { type: "token", text: "退订后不该收到" });
  eq("订阅收到 2 条且 seq 接续文件行数", got.map((g) => g.seq), [3, 4]);
  eq("退订后不再收到", got.length, 2);

  markTurnInFlight(TENANT, SESSION, true);
  eq("in-flight 置位", isTurnInFlight(TENANT, SESSION), true);
  markTurnInFlight(TENANT, SESSION, false);
  eq("in-flight 清位", isTurnInFlight(TENANT, SESSION), false);

  console.log("\n[2] GET /api/session/:id/attach（同进程 app.request，实时推送才测得到）");
  try {
    const read = (signal?: AbortSignal) =>
      app.request(`/api/session/${SESSION}/attach`, { headers: { "X-Dev-User": TENANT }, signal });

    // ① 没有在跑的 turn → 回放完立刻收流
    const t0 = Date.now();
    const res = await read();
    const text = await res.text();
    const frames = text
      .split("\n\n")
      .map((c) => c.split("\n").find((l) => l.startsWith("data:"))?.slice(5).trim())
      .filter(Boolean)
      .map((s) => JSON.parse(s as string));
    const kinds = frames.map((f) => (f.t === "ev" ? `ev:${f.data?.type}` : f.t));
    eq("回放全部记录并以 end 收尾", kinds, [
      "turn",
      "ev:token",
      "ev:done",
      "turn",
      "ev:token",
      "ev:token",
      "end",
    ]);
    if (Date.now() - t0 < 3000) ok(`无在跑 turn 时不吊住连接（${Date.now() - t0}ms 返回）`);
    else bad("收流", "回放完仍挂着");

    // ② 有在跑的 turn → 挂着，新事件实时推过来
    markTurnInFlight(TENANT, SESSION, true);
    const ac = new AbortController();
    const live: string[] = [];
    const streamed = (async () => {
      const r = await read(ac.signal);
      const reader = r.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) !== -1) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const d = chunk.split("\n").find((l) => l.startsWith("data:"))?.slice(5).trim();
          if (!d) continue;
          const f = JSON.parse(d);
          live.push(f.t === "ev" ? `ev:${f.data?.type}` : f.t);
        }
      }
    })();

    await sleep(600); // 等回放完、进入 live
    logEvent(TENANT, SESSION, { type: "token", text: "挂载后产生的" });
    await sleep(400);
    const beforeEnd = [...live];
    logEvent(TENANT, SESSION, { type: "done" }); // 这一轮结束 → 服务端应主动收流
    markTurnInFlight(TENANT, SESSION, false);
    await Promise.race([streamed, sleep(3000)]);

    if (beforeEnd.includes("live")) ok("在跑时发 live 帧（前端据此显示仍在生成）");
    else bad("live 帧", `未收到：${beforeEnd.join(",")}`);
    // 回放里本来就有 3 个 token（见 [1]），再加挂载后新写的 1 个 = 4
    if (beforeEnd.filter((k) => k === "ev:token").length === 4) ok("挂载后的新事件实时推达");
    else bad("实时推送", `token 数=${beforeEnd.filter((k) => k === "ev:token").length}，期望 4`);
    if (live[live.length - 1] === "ev:done") ok("收到 done 后服务端主动收流");
    else bad("收流", `末帧=${live[live.length - 1]}`);
    ac.abort();
  } finally {
    try {
      rmSync(tenantPaths(TENANT).base, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  console.log(`\n结果：${pass} 通过，${fail} 失败（临时租户已清理：${TENANT}）`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
