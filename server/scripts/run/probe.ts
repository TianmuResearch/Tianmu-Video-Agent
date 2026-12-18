/**
 * 离线自检（不消耗额度、不需要真实 LLM 调用）：
 *   1. 校验 .pi/skillhub 能被发现且 SKILL.md 解析正常
 *   2. 用占位 key 为该租户的每个智能体走通 createAgentSessionFor，确认模型解析 + 工具/技能装配
 *   3. 内置体提示词点名的技能是否都在
 *   4. 哪些内置体正被租户覆盖遮蔽（改 .pi/agenthub 对它们不生效）
 * 用法：npm -w server run probe
 */
import "../../src/env.js";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { listHub, validateHub } from "../../src/skillhub.js";
import { BUILTIN_AGENT_IDS, listAgents, resolveAgent } from "../../src/agenthub.js";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, SKILLHUB_DIR, dataDir } from "../../src/paths.js";
import { loadBuiltinAgents } from "../../src/builtinAgents.js";

async function main() {
  console.log("REPO_ROOT =", REPO_ROOT);

  // 1) 中心技能库发现
  const skills = loadSkillsFromDir({ dir: SKILLHUB_DIR, source: "project" });
  console.log("\n[skillhub] 库里:", skills.skills.map((s) => s.name));
  const vg = skills.skills.find((s) => s.name === "video-generation");
  console.log("[skills] video-generation 存在:", !!vg);
  if (vg) console.log("[skills] description:", vg.description.slice(0, 60) + "…");
  if (skills.diagnostics.length) console.log("[skills] 诊断:", skills.diagnostics);

  // 结构体检：frontmatter 坏了 pi 不抛错、只留一条 diagnostics，技能就**安静消失**了。
  // 这里把致命项单独拎出来并让 probe 非零退出——不然 CI 里等于没查。
  const hubProblems = validateHub();
  const fatalProblems = hubProblems.filter((x) => x.fatal);
  for (const x of hubProblems) console.log(`[skillhub] ${x.fatal ? "✗ 致命" : "⚠️ 提示"} ${x.skill}: ${x.why}`);
  if (!hubProblems.length) console.log("[skillhub] 结构体检通过");
  if (fatalProblems.length) {
    // 非零退出：不然 CI 里打了也白打
    console.error(`[skillhub] ✗ ${fatalProblems.length} 处致命结构问题——这些技能不会被加载`);
    process.exitCode = 1;
  }

  // 2) session + 工具注册（用占位 key 让模型解析通过，不发起真实请求）
  if (!process.env.OPENROUTER_API_KEY && !process.env.ANTHROPIC_API_KEY) {
    process.env.ANTHROPIC_API_KEY = "sk-ant-placeholder-for-probe";
    process.env.AGENT_MODEL = process.env.AGENT_MODEL ?? "anthropic/claude-sonnet-5";
    console.log("\n[probe] 未检测到真实 key，使用占位 key 仅验证装配");
  }

  const { createAgentSessionFor } = await import("../../src/agent.js");
  const { listAgents } = await import("../../src/agenthub.js");
  const { listInstalled } = await import("../../src/skillhub.js");
  const { listEnabledTools } = await import("../../src/toolhub.js");

  // 技能/工具集来自「该租户装了什么」∩「该智能体选了什么」：probe 用 default 租户
  const TENANT = "default";
  console.log(
    `\n[hub] 租户 ${TENANT} 已装技能:`,
    listInstalled(TENANT).map((s) => `${s.name}${s.kind === "custom" ? "(自建)" : s.kind === "broken" ? "(断链)" : ""}`),
  );
  console.log(`[hub] 租户 ${TENANT} 已装工具:`, listEnabledTools(TENANT));

  for (const def of listAgents(TENANT)) {
    const tag = `${def.label}(${def.id})${def.builtin ? " 内置" : ""}`;
    try {
      const { session } = await createAgentSessionFor({
        sessionId: `probe-${def.id}`,
        agentId: def.id,
        tenantId: TENANT,
      });
      console.log(`\n[${tag}] 创建成功 ✅`);
      console.log(`[${tag}] 激活工具:`, session.getActiveToolNames?.());
      // 运行时系统 prompt 必须真的带出 <available_skills> 块，否则模型看不见技能（resourceLoader.reload 坑）。
      // 注意不能只判断是否含 "available_skills" 字样——我们自己的系统提示词里也提到它，会假阳性。
      const sp: string = (session as any).systemPrompt ?? "";
      const i = sp.lastIndexOf("<available_skills>");
      const visible = i < 0 ? [] : [...sp.slice(i).matchAll(/<name>([^<]+)<\/name>/g)].map((m) => m[1]);
      console.log(`[${tag}] prompt 里可见技能(${visible.length}):`, visible);
      // 只有「本该有技能」的体才要求 prompt 里出现技能块。
      // 挂技能等于同一套说两遍），它们没有技能块是正确状态，不该判失败。
      const expectSkills = resolveAgent(TENANT, def).skills.length > 0;
      if (expectSkills && !visible.length) {
        console.error(`[${tag}] ⚠ 该体装了技能但 systemPrompt 里没有技能块——模型将看不到（resourceLoader.reload 坑）`);
        process.exitCode = 1;
      } else if (!expectSkills) {
        console.log(`[${tag}] （该体 skills 为空，无技能块属预期）`);
      }
      session.dispose?.();
    } catch (err) {
      console.error(`\n[${tag}] 创建失败:`, (err as Error).message);
      process.exitCode = 1;
    }
  }
  checkPromptSkillRefs();
  checkShadowedBuiltins();
}

/** 检查系统提示词中引用的技能是否存在。 */
function checkPromptSkillRefs(): void {
  // 内置体定义与租户无关，用 default 取即可
  const RE = /\bcustom-(?:[a-z0-9]+-)+(?:workflow|replica|hardcut|cut|motion)\b/g;
  const inHub = new Set(listHub().map((s) => s.name));
  console.log("\n=== 提示词里点名的技能是否都在 ===");
  const builtins = listAgents("default").filter((d) => (BUILTIN_AGENT_IDS as readonly string[]).includes(d.id));
  for (const def of builtins) {
    const mounted = new Set(def.skills ?? []);
    const bad = new Map<string, string>();
    for (const m of def.systemPrompt.matchAll(RE)) {
      const ref = m[0];
      if (mounted.has(ref)) continue;
      if (m.index !== undefined && def.systemPrompt[m.index - 1] === ".") continue; // npm 包名
      bad.set(ref, inHub.has(ref) ? "库里有但该体没装" : "库里根本没有");
    }
    if (!bad.size) continue;
    for (const [ref, why] of bad) {
      console.error(`[${def.label}(${def.id})] ⚠ 提示词点名「${ref}」——${why}`);
    }
    process.exitCode = 1;
  }
}

/** 报告使用了工作区覆盖配置的内置智能体。 */
function checkShadowedBuiltins(): void {
  console.log("\n=== 内置体是否被租户覆盖遮蔽 ===");
  const root = join(dataDir(), "tenants");
  if (!existsSync(root)) return console.log("（还没有任何租户数据）");
  // 遍历**全部**租户，不只是 default——要找的恰恰是那个你忘了的租户
  let hit = 0;
  for (const t of readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    const shadowed = listAgents(t.name).filter((d) => d.shadowed);
    if (!shadowed.length) continue;
    hit += shadowed.length;
    console.log(`  租户 ${t.name}：`);
    for (const d of shadowed) {
      const repo = repoPrompt(d.id);
      const drift = repo === undefined ? "（仓库里没有这个 id）" : `仓库 ${repo} 字`;
      const mark = repo !== undefined && repo !== d.systemPrompt.length ? "  ⚠️ 已分叉" : "";
      console.log(`    ${d.id.padEnd(30)} 覆盖 ${String(d.systemPrompt.length).padStart(6)} 字 vs ${drift}${mark}`);
    }
  }
  if (!hit) return console.log("  无——所有租户读到的都是 .pi/agenthub 里的定义 ✅");
  console.log("  ↑ 这些体改 .pi/agenthub/<id>/system.md **不会生效**；删掉对应的租户 JSON 即恢复。");
}

/** 一次加载完整内置目录后按 id 查找提示词长度。 */
let repoLens: Map<string, number> | undefined;
function repoPrompt(id: string): number | undefined {
  if (!repoLens) {
    repoLens = new Map(loadBuiltinAgents(BUILTIN_AGENT_IDS).map((r) => [r.id, r.systemPrompt.length]));
  }
  return repoLens.get(id);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
