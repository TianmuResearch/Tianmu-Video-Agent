import { localize, requestLanguage, inEnglish } from "./language.js";
/**
 * 智能体定义层：内置体 + 租户自建体。
 *
 * 两层模型：
 * - **Hub = 租户库存**：租户装了哪些技能（skillhub 软链）与工具（toolhub 名单）。
 * - **智能体 = 从库存里选一套**：自己的角色提示词 + skill set + tool set。
 *   `skills`/`tools` 为 null 表示「跟随租户已装的全部」——出片体就是这样，
 *   所以租户在 Hub 里装什么，它就多什么。自动选择的剧本技能会按视频后端匹配。
 *
 * ## 定义存在哪
 *
 * - **内置体**：`.pi/agenthub/<id>/{agent.json, system.md}`，跟着仓库走。
 *   提示词以 Markdown 保存，由 builtinAgents.ts 在加载时读取。
 * - **自建体**：`data/tenants/<id>/agents/<agentId>.json`，租户私有、随租户目录走。
 * - **租户改内置体**：也落成上面那份 JSON，**整份冻结**（含提示词全文）并完全覆盖内置定义。
 *   此后改 `.pi/agenthub/<id>/system.md` 对该租户不再生效，删掉 JSON = 恢复出厂。
 *   `npm -w server run probe` 会把当前的遮蔽情况列出来。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tenantPaths } from "./paths.js";
import { loadBuiltinAgents } from "./builtinAgents.js";
import { tierForBackend } from "./scripts.js";
import { listInstalled } from "./skillhub.js";
import { listEnabledTools } from "./toolhub.js";

/** 内置默认体 id：左边栏第一个 tab，不可删 */
export const DEFAULT_AGENT = "aigc-agent";
export const BUILTIN_AGENT_IDS = [DEFAULT_AGENT];
const retiredAgentIds = new Set(["agent-creator", "aigc-tianmu-video"]);

/** pi 支持的思考档位（@earendil-works/pi-agent-core 的 ThinkingLevel）。空=用 DEFAULT_THINKING */
export const THINKING_LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
export const DEFAULT_THINKING = "medium";

/**
 * temperature 的取值范围。上限取 2（OpenAI 系接口的上限）；超出范围的端点会 400，
 * 与其让用户在聊天时看到一句莫名其妙的报错，不如保存时就挡掉。
 */
export const TEMPERATURE_MIN = 0;
export const TEMPERATURE_MAX = 2;

/**
 * 归一化 temperature：非数字/超范围一律 undefined = **不发这个字段**、用服务端默认。
 *
 * 「不设」和「设成 0」必须区分开：0 是合法值（贪心解码、结果确定），
 * 所以不能用 `|| undefined` 这种把 0 也吃掉的写法。
 */
export function normTemperature(v: unknown): number | undefined {
  // ⚠️ 空串必须先挡掉：Number("") 和 Number(" ") 都是 **0**，
  //    不挡的话表单里「留空」会被存成 temperature=0（贪心解码），和用户意图正好相反。
  if (typeof v === "string" && v.trim() === "") return undefined;
  const n = typeof v === "string" ? Number(v.trim()) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) return undefined;
  if (n < TEMPERATURE_MIN || n > TEMPERATURE_MAX) return undefined;
  return n;
}

export interface AgentDef {
  id: string;
  label: string;
  systemPrompt: string;
  /** 选中的技能名；null = 跟随租户已装全部 */
  skills: string[] | null;
  /** 选中的工具名；null = 跟随租户已装全部 */
  tools: string[] | null;
  /** 该体默认视频后端（决定出片模型 + 剧本库档位）；空=用全局默认 */
  videoBackend?: string;
  /**
   * 该体的 agentic 模型规格串（`<provider>/<modelId>`，如 `openrouter/z-ai/glm-5.2`）。
   * 空 = 用全局 `AGENT_MODEL`。候选见 models.ts，但不限于那几个——保存时现场解析校验。
   */
  model?: string;
  /** 模型思考档位，留空采用默认值。 */
  thinkingLevel?: string;
  /** 留空使用后端默认温度。显式传零是有效的采样设置。 */
  temperature?: number;
  /** 内置体：可改不可删（改动落成租户文件覆盖） */
  builtin?: boolean;
  /**
   * **只在内存里存在，不落盘**：该内置体已被本租户的覆盖文件接管。
   *
   * 一旦为 true，`.pi/agenthub/<id>/system.md` 的改动对这个租户就**不再生效**——
   * 覆盖文件是整份自包含的、含冻结的提示词全文。这个字段只用来把这件事显示出来，
   * 因为它没有任何外在表现：界面上照常显示、照常能用，只是改仓库不管用。
   */
  shadowed?: boolean;
}

/** id 规则：小写字母/数字/连字符（同时挡目录穿越） */
const AGENT_ID = /^[a-z0-9-]+$/;

function agentsDir(tenantId?: string): string {
  return join(tenantPaths(tenantId).base, "agents");
}

function agentFile(tenantId: string | undefined, id: string): string {
  return join(agentsDir(tenantId), `${id}.json`);
}

/**
 * 字段归一化。**内置体（.pi/agenthub）与租户覆盖文件走同一条路**——
 * 两边各写一份校验，迟早会出现「同样的 temperature: 3，内置体和租户文件行为不同」这种鬼故事。
 */
function normalizeAgentDef(raw: Partial<AgentDef> & { id: string }): AgentDef {
  return {
    id: raw.id,
    label: raw.label || raw.id,
    systemPrompt: raw.systemPrompt || "",
    skills: Array.isArray(raw.skills) ? raw.skills : null,
    tools: Array.isArray(raw.tools) ? raw.tools : null,
    videoBackend: typeof raw.videoBackend === "string" ? raw.videoBackend : undefined,
    model: typeof raw.model === "string" ? raw.model : undefined,
    thinkingLevel:
      typeof raw.thinkingLevel === "string" && THINKING_LEVELS.includes(raw.thinkingLevel)
        ? raw.thinkingLevel
        : undefined,
    temperature: normTemperature(raw.temperature),
    builtin: BUILTIN_AGENT_IDS.includes(raw.id),
  };
}

function readAgentFile(path: string): AgentDef | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<AgentDef>;
    if (!raw.id || !AGENT_ID.test(raw.id)) return null;
    return normalizeAgentDef({ ...raw, id: raw.id });
  } catch {
    return null;
  }
}

/**
 * 内置体：现读 `.pi/agenthub/<id>/`，**不缓存**。
 *
 * 不缓存是刻意的：`tsx watch` 只监视被 import 的模块，`.md` 不在其中，
 * 一缓存就得重启才能看到提示词改动——那正是把提示词搬出 TS 想消除的摩擦。
 * 代价是每次约 12 次 readFileSync，相对一次模型调用可忽略。
 *
 * ⚠️ 已经在跑的会话仍拿不到新提示词：pi 建 session 时就把 systemPrompt 定死了
 * （与「工具注册表建 session 时定型」同理）。新开一轮即可。
 */
function builtins(): AgentDef[] {
  return loadBuiltinAgents(BUILTIN_AGENT_IDS).map((r) => normalizeAgentDef(r));
}

/** 某租户的全部智能体：内置体按 BUILTIN_AGENT_IDS 顺序在前（被租户改过则用租户那份），后面是自建体 */
export function listAgents(tenantId?: string): AgentDef[] {
  const dir = agentsDir(tenantId);
  const custom: AgentDef[] = [];
  const overrides = new Map<string, AgentDef>();
  if (existsSync(dir)) {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      const def = readAgentFile(join(dir, f));
      if (!def || retiredAgentIds.has(def.id)) continue;
      if (BUILTIN_AGENT_IDS.includes(def.id)) overrides.set(def.id, def);
      else custom.push(def);
    }
  }
  custom.sort((a, b) => a.label.localeCompare(b.label));
  // 被租户覆盖的内置体打上 shadowed：saveAgent 是逐字段自己拼对象的，这个标记漏不到盘上
  return [
    ...builtins().map((b) => {
      const o = overrides.get(b.id);
      if (!o) return b;
      if (o.systemPrompt !== b.systemPrompt) {
        const other = requestLanguage.run(inEnglish() ? "zh" : "en",
          () => builtins().find(agent => agent.id === b.id));
        if (o.systemPrompt === other?.systemPrompt) return { ...o, systemPrompt: b.systemPrompt, shadowed: true };
      }
      return { ...o, shadowed: true };
    }),
    ...custom,
  ];
}

/** 取一个智能体定义；id 不存在时回落默认体（老会话带着已删的 agentId 也不会炸） */
export function getAgent(tenantId: string | undefined, id?: string): AgentDef {
  const all = listAgents(tenantId);
  return all.find((a) => a.id === id) ?? all[0];
}

/**
 * 把定义解析成实际生效的技能/工具名单：
 * null → 跟随租户已装全部；给了名单 → 与已装取交集（Hub 里卸掉的，agent 也就没有了）。
 */
export function resolveAgent(
  tenantId: string | undefined,
  def: AgentDef,
): { skills: string[]; tools: string[] } {
  const installedSkills = listInstalled(tenantId ?? "default").map((s) => s.name);
  const installedTools = listEnabledTools(tenantId);
  let skills = def.skills ? def.skills.filter((n) => installedSkills.includes(n)) : installedSkills;
  if (!def.skills) {
    // distill 二选一（按后端档位）：高级体（advanced）只留单次直出版 distill-skill，
    // 基础体（budget）只留工作流分步版 distill-skill-workflow。
    const drop = tierForBackend(def.videoBackend) === "budget" ? "distill-skill" : "distill-skill-workflow";
    skills = skills.filter((n) => n !== drop);
  }
  return {
    skills,
    tools: def.tools ? def.tools.filter((n) => installedTools.includes(n)) : installedTools,
  };
}

export interface SaveAgentInput {
  id: string;
  label: string;
  systemPrompt?: string;
  skills?: string[] | null;
  tools?: string[] | null;
  videoBackend?: string;
  model?: string;
  thinkingLevel?: string;
  /** 采样温度；给 undefined 或非法值 = 不设，请求里不带这个字段 */
  temperature?: number;
}

export function saveAgent(tenantId: string | undefined, input: SaveAgentInput): AgentDef {
  const label = (input.label ?? "").trim();
  if (!label) throw new Error(localize("An agent name is required", "智能体名称不能为空"));
  const id = input.id;
  const current = listAgents(tenantId).find((agent) => agent.id === id);
  if (!current) throw new Error(localize("Agent not found", "智能体不存在"));
  const def: AgentDef = {
    id,
    label,
    systemPrompt: (input.systemPrompt ?? "").trim() || current.systemPrompt,
    skills: input.skills === undefined ? null : input.skills,
    tools: input.tools === undefined ? null : input.tools,
    videoBackend: input.videoBackend?.trim() || undefined,
    model: input.model?.trim() || undefined,
    thinkingLevel: THINKING_LEVELS.includes((input.thinkingLevel ?? "").trim())
      ? input.thinkingLevel!.trim()
      : undefined,
    // 非法/超范围一律落成 undefined = 不发这个字段（见 normTemperature）
    temperature: normTemperature(input.temperature),
    builtin: BUILTIN_AGENT_IDS.includes(id),
  };
  mkdirSync(agentsDir(tenantId), { recursive: true });
  writeFileSync(agentFile(tenantId, id), JSON.stringify(def, null, 2), "utf8");
  return def;
}
