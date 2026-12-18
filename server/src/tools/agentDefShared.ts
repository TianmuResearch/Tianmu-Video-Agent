/** 智能体配置工具共用的工作区校验与名单处理。 */
import { listAgents, type AgentDef } from "../agenthub.js";
import { listInstalled } from "../skillhub.js";

/** 智能体类工具的共用注入：租户取自会话身份，已装工具名由 toolhub 注入（断循环 import） */
export interface AgentEditConfigLike {
  getTenantId: () => string | undefined;
  installedToolNames: (tenantId?: string) => string[];
}

/** 视频后端候选（与 .env.example 的 VIDEO_BACKEND 一致） */
export const VIDEO_BACKENDS = [
  "happyhorse",
  "hailuo",
  "seedance",
  "vidu",
  "ltx",
  "tianmu-video",
  "openrouter",
];

/** skills/tools 里表示「跟随租户已装全部」的哨兵值（对齐 AgentDef 里的 null 语义） */
export const FOLLOW_ALL = "*";

/**
 * 取本租户某个智能体，**不存在就报错**。
 * 刻意不用 agenthub.getAgent——它在 id 找不到时会回落成第一个体（为了让带着已删 agentId
 * 的老会话不炸）。那个兜底用在这里是灾难：模型拼错 id 就会静默改到「AIGC智能体」上。
 */
export function requireAgent(tenantId: string | undefined, id: string): AgentDef {
  const all = listAgents(tenantId);
  const hit = all.find((a) => a.id === id);
  if (!hit) {
    throw new Error(
      `本租户没有 id 为「${id}」的智能体。现有的是：${all.map((a) => `${a.id}(${a.label})`).join("、")}。`,
    );
  }
  return hit;
}

/** 校验技能/工具名是否都已装；有没装的就报错并回正确名单，供模型自纠 */
export function assertInstalled(
  given: string[] | undefined,
  installed: string[],
  what: string,
): void {
  if (!given) return;
  const bad = given.map((s) => s.trim()).filter((s) => s && s !== FOLLOW_ALL && !installed.includes(s));
  if (bad.length) {
    throw new Error(
      `这些${what}本租户没装，给了也会被静默过滤掉：${bad.join("、")}。` +
        `本租户已装的${what}是：${installed.join("、") || "（无）"}。` +
        `请先用 list_capabilities 核对，或让用户去 Hub 里装上再来。`,
    );
  }
}

/** 本租户已装技能名 */
export function installedSkillNames(tenantId: string | undefined): string[] {
  return listInstalled(tenantId ?? "default").map((s) => s.name);
}

/**
 * 把工具入参的名单归一成 AgentDef 的 skills/tools 语义：
 * undefined → undefined（由调用方决定是「跟随全部」还是「保持不变」）；
 * ["*"] → null（跟随租户已装全部）；其余 → 去空白去重后的数组。
 */
export function normalizeNames(v: string[] | undefined): string[] | null | undefined {
  if (v === undefined) return undefined;
  const list = v.map((s) => s.trim()).filter(Boolean);
  if (list.length === 1 && list[0] === FOLLOW_ALL) return null;
  return [...new Set(list.filter((s) => s !== FOLLOW_ALL))];
}

/** 一行摘要，回给模型/用户看改动结果 */
export function describeNames(n: string[] | null, what: string): string {
  if (n === null) return `${what}：跟随租户已装全部`;
  return n.length ? `${what}（${n.length}）：${n.join("、")}` : `${what}：无`;
}
