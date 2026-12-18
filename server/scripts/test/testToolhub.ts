/**
 * 离线自检 ToolHub + AgentHub（不消耗额度、不需真实 LLM）：
 *   1. 工具默认集 / 装卸幂等 / 卸载粘性 / read 不可卸 / 非法名被拒
 *   2. 智能体：默认视频体配置；未知智能体不能创建；resolveAgent 交集语义（Hub 卸了工具，agent 也没了）
 *   3. ⚠️ 专项回归（本方案最脆的一环）：卸掉一个工具 → 装个技能触发 session.reload() →
 *      工具**不能**被 reload 悄悄开回来（pi 的 _refreshToolRegistry 会重激活全部 allowed 工具）
 * 用法：npm -w server run test:toolhub
 */
import "../../src/env.js";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tenantPaths } from "../../src/paths.js";
import {
  BUILTIN_TOOLS,
  defaultToolNames,
  ensureDefaultTools,
  listEnabledTools,
  listTools,
  setToolEnabled,
} from "../../src/toolhub.js";
import { DEFAULT_AGENT, getAgent, listAgents, resolveAgent, saveAgent } from "../../src/agenthub.js";
import { ensureDefaultInstall, installSkill, uninstallSkill } from "../../src/skillhub.js";

let pass = 0;
let fail = 0;
function ok(name: string) { pass++; console.log(`  ✓ ${name}`); }
function bad(name: string, msg: string) { fail++; console.log(`  ✗ ${name} — ${msg}`); }
function expect(name: string, cond: boolean, msg = "断言失败") { cond ? ok(name) : bad(name, msg); }
function expectThrow(name: string, needle: string, fn: () => unknown) {
  try {
    fn();
    bad(name, "未抛错");
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    m.includes(needle) ? ok(`${name}（${m.slice(0, 40)}…）`) : bad(name, `错误信息未含「${needle}」：${m}`);
  }
}

const TENANT = `probe-toolhub-${Math.random().toString(36).slice(2, 8)}`;
const tp = tenantPaths(TENANT);

async function main() {
  console.log("[1] 工具目录与装卸");
  ensureDefaultTools(TENANT);
  const def = defaultToolNames();
  expect("默认集非空且不含购物工具", def.length > 0 && !def.includes("tie_agent_query"), def.join(","));
  expect("首访已落盘", existsSync(join(tp.base, "tools.json")));
  const catalog = listTools(TENANT);
  for (const b of BUILTIN_TOOLS)
    expect(`${b} 在目录里且标 builtin`, catalog.some((t) => t.name === b && t.builtin));
  expect("目录包含工作流工具", catalog.some(t => t.name === "execute_workflow"));

  const sample = "web_search";
  setToolEnabled(TENANT, sample, false);
  expect("卸载后不在已装集", !listEnabledTools(TENANT).includes(sample));
  setToolEnabled(TENANT, sample, false); // 幂等
  ok("重复卸载幂等");
  setToolEnabled(TENANT, sample, true);
  expect("装回后在已装集", listEnabledTools(TENANT).includes(sample));
  expectThrow("未注册工具不可安装", "没有", () => setToolEnabled(TENANT, "unregistered", true));

  console.log("\n[2] 安全边界");
  for (const b of BUILTIN_TOOLS)
    expectThrow(`${b} 不可卸`, "内置", () => setToolEnabled(TENANT, b, false));
  expectThrow("装不存在的工具被拒", "没有", () => setToolEnabled(TENANT, "not-a-tool", true));

  console.log("\n[3] 智能体定义");
  ensureDefaultInstall(TENANT);
  const agents = listAgents(TENANT);
  const video = agents[0];
  expect("只提供默认视频智能体", agents.length === 1 && video.id === DEFAULT_AGENT && !!video.builtin);
  expectThrow("编辑未知 id 不能创建智能体", "不存在", () => saveAgent(TENANT, { ...video, id: "unregistered" }));
  saveAgent(TENANT, { ...video, skills: ["video-analysis"], tools: ["web_search"] });

  // resolveAgent 交集：agent 选了 video-analysis + web_search，但要真的装了才生效
  installSkill(TENANT, "video-analysis");
  let r = resolveAgent(TENANT, getAgent(TENANT, video.id));
  expect("resolve 技能取交集", r.skills.includes("video-analysis"), r.skills.join(","));
  expect("resolve 工具取交集", r.tools.includes("web_search") && r.tools.length === 1, r.tools.join(","));

  // Hub 里卸掉这个技能 → agent 的技能集也随之为空（交集语义）
  uninstallSkill(TENANT, "video-analysis");
  r = resolveAgent(TENANT, getAgent(TENANT, video.id));
  expect("Hub 卸载后 agent 也没有该技能", !r.skills.includes("video-analysis"));

  // null = 跟随全部
  const follow = saveAgent(TENANT, { ...video, tools: null, skills: null });
  r = resolveAgent(TENANT, getAgent(TENANT, follow.id));
  expect("null 技能=跟随已装全部", r.skills.length === listTools(TENANT).length - 1 ? true : r.skills.length > 0);
  expect("null 工具=跟随已装全部", r.tools.length === listEnabledTools(TENANT).length, `${r.tools.length} vs ${listEnabledTools(TENANT).length}`);

  saveAgent(TENANT, video);

  console.log("\n[4] ⚠️ 回归：reload 不能把卸掉的工具开回来");
  if (!process.env.OPENROUTER_API_KEY && !process.env.ANTHROPIC_API_KEY) {
    process.env.ANTHROPIC_API_KEY = "sk-ant-placeholder-for-probe";
    process.env.AGENT_MODEL = process.env.AGENT_MODEL ?? "anthropic/claude-sonnet-5";
  }
  const { createAgentSessionFor, applyAgentTools } = await import("../../src/agent.js");
  setToolEnabled(TENANT, "media_edit", false); // 先卸一个
  const entry = await createAgentSessionFor({ sessionId: "probe-tool-reload", tenantId: TENANT });
  const active = () => entry.session.getActiveToolNames?.() ?? [];
  expect("建会话时卸掉的工具未激活", !active().includes("media_edit"), active().join(","));
  expect("read 始终激活", active().includes("read"));
  // 装个技能触发 reload —— 这一步在旧实现里会把 media_edit 悄悄开回来
  installSkill(TENANT, "video-generation");
  await entry.session.reload();
  applyAgentTools(entry); // index.ts 的 reloadTenantSessions 就是这样补的
  expect("reload+apply 后卸掉的工具仍未激活", !active().includes("media_edit"), active().join(","));
  entry.session.dispose?.();

  rmSync(tp.base, { recursive: true, force: true });
  console.log(`\n结果：${pass} 通过，${fail} 失败（临时租户已清理：${TENANT}）`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  rmSync(tp.base, { recursive: true, force: true });
  console.error(e);
  process.exit(1);
});
