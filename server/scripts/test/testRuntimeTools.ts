/** memory 与 get_runtime_context 的行为测试。重点：租户/会话隔离、互斥参数、凭据不外泄。 */
import "../../src/env.js";
import { rmSync } from "node:fs";
import { tenantPaths } from "../../src/paths.js";
import { createRuntimeContextTool } from "../../src/tools/runtimeContext.js";
import {
  createMemoryCanvasTool, createMemoryGetTool, createMemorySearchTool, createMemoryWriteTool,
} from "../../src/tools/memoryTools.js";

let pass = 0, fail = 0;
const ok = (n: string, x = "") => { pass++; console.log(`  ✓ ${n}${x ? "  " + x : ""}`); };
const bad = (n: string, w: string) => { fail++; console.log(`  ✗ ${n}  ${w}`); };
const cfg = (t: string, s = "sess-1", a = "aigc-agent") =>
  ({ getTenantId: () => t, getSessionId: () => s, getAgentId: () => a });
const call = async (tool: any, p: unknown) => {
  try { const r = await tool.execute("t", p as never, undefined as never, undefined as never); return { ok: true, text: r.content[0].text as string }; }
  catch (e) { return { ok: false, text: (e as Error).message }; }
};

async function main() {
  const A = "probe-mem-a", B = "probe-mem-b";
  for (const t of [A, B]) rmSync(tenantPaths(t).base, { recursive: true, force: true });

  // ── memory 写读搜 ──
  const wA = createMemoryWriteTool(cfg(A)), sA = createMemorySearchTool(cfg(A)), gA = createMemoryGetTool(cfg(A));
  let r = await call(wA, { content: "用户预算 200 元以内，忌口香菜", scope: "user", type: "preference", importance: 8 });
  r.ok && r.text.includes("已记住") ? ok("memory_write") : bad("memory_write", r.text);
  const id = /id=([A-Za-z0-9_]+)/.exec(r.text)?.[1] ?? "";  // 返回文案用的是全角括号，别用 \) 收尾

  r = await call(sA, { query: "预算" });
  r.ok && r.text.includes("香菜") ? ok("memory_search 命中") : bad("memory_search 命中", r.text.slice(0, 80));

  r = await call(gA, { id });
  r.ok && r.text.includes("香菜") ? ok("memory_get 按 id") : bad("memory_get 按 id", r.text.slice(0, 80));

  r = await call(sA, { query: "完全不相干的词xyz" });
  r.ok && r.text.includes("搜不到不代表") ? ok("搜不到时如实说明", "不误导成「用户没提过」") : bad("搜不到时如实说明", r.text.slice(0, 80));

  // ── 租户隔离 ──
  const sB = createMemorySearchTool(cfg(B));
  r = await call(sB, { query: "香菜" });
  r.ok && !r.text.includes("香菜") ? ok("租户隔离", "B 看不到 A 的记忆") : bad("租户隔离", "⚠️ 串租户了");

  // ── 会话隔离（session scope）──
  await call(createMemoryWriteTool(cfg(A, "sess-1")), { content: "本会话临时：想要红色", scope: "session" });
  r = await call(createMemorySearchTool(cfg(A, "sess-2")), { query: "红色" });
  r.ok && !r.text.includes("红色") ? ok("会话隔离", "另一个会话看不到 session 记忆") : bad("会话隔离", "⚠️ 串会话了");
  r = await call(createMemorySearchTool(cfg(A, "sess-1")), { query: "红色" });
  r.ok && r.text.includes("红色") ? ok("同会话可见") : bad("同会话可见", r.text.slice(0, 80));

  // ── 画布互斥 ──
  const cv = createMemoryCanvasTool(cfg(A));
  r = await call(cv, { updates: [{ id: "n1" }], new_canvas_mermaid: "graph TD" });
  !r.ok && r.text.includes("只能给一个") ? ok("画布参数互斥被拦") : bad("画布参数互斥被拦", r.text);
  r = await call(cv, {});
  !r.ok ? ok("画布两个都不给被拦") : bad("画布两个都不给被拦", "竟然通过");
  r = await call(cv, { new_canvas_mermaid: "graph TD\n A-->B" });
  r.ok ? ok("画布整体替换") : bad("画布整体替换", r.text);

  // ── runtime_context ──
  const rc = createRuntimeContextTool({ ...cfg(A), getVideoBackend: () => "happyhorse" });
  r = await call(rc, { key: "time" });
  const today = new Date().toISOString().slice(0, 10);
  r.ok && r.text.includes(today) ? ok("time 与系统日期一致", today) : bad("time 与系统日期一致", r.text.slice(0, 80));

  r = await call(rc, { key: "operator" });
  r.ok && r.text.includes(A) ? ok("operator 返回工作区标识") : bad("operator 标注", r.text.slice(0, 80));

  r = await call(rc, {});
  r.ok && r.text.includes(A) ? ok("省略 key 返回业务上下文") : bad("省略 key", r.text.slice(0, 80));

  r = await call(rc, { key: "secretStuff" });
  !r.ok ? ok("未知 key 报错") : bad("未知 key 报错", "竟然通过");

  for (const t of [A, B]) rmSync(tenantPaths(t).base, { recursive: true, force: true });
  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  if (fail) process.exitCode = 1;
}
main();
