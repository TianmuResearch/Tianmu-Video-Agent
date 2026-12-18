/**
 * 会话上下文 + 按「智能体定义」装配运行配置。
 *
 * 技能与工具都不再写死在这里：
 * - 技能集 = 该租户装了什么（skillhub 软链）∩ 该智能体选了什么（agenthub 定义）
 * - 工具集 = 该租户装了什么（toolhub 名单）∩ 该智能体选了什么
 * 见 agenthub.resolveAgent。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { getAgent, resolveAgent, type AgentDef } from "./agenthub.js";
import { buildAllTools, type ToolBuildOpts } from "./toolhub.js";

/** 每个会话的可变上下文 */
export interface SessionContext {
  sessionId: string;
  /** 用哪个智能体（agenthub 里的定义 id）。缺省 = 内置默认体 */
  agentId?: string;
  /** 工作区标识，用于隔离会话、技能和媒体文件。 */
  tenantId?: string;
  productImageDataUrl?: string;
  videoBackend?: string;
  lastAudioUrl?: string;
  /** 本会话当前生效的剧本（用户指定或 pick_script 匹配到），供后续轮次沿用不重复匹配 */
  pickedScript?: { name: string; title: string };
  /** create_skill 写入新技能后置位：本轮结束由 index.ts 触发 session 热重载 */
  pendingReload?: boolean;
}

export interface AgentConfig {
  /** 工具**全集**（注册表）。真正激活哪些由 agent.ts 的 applyAgentTools 收窄——
   *  pi 的 `tools` 参数会过滤注册表本身，没进来的运行时再也启不起来。 */
  allTools: ToolDefinition[];
  /** 该智能体实际激活的工具名 */
  activeToolNames: string[];
  /** 该智能体可见的技能名 */
  skillNames: string[];
  /** 覆盖 pi 默认的 "expert coding assistant" 底座 */
  systemPrompt: string;
  def: AgentDef;
}

export function buildAgentConfig(ctx: SessionContext, opts: ToolBuildOpts): AgentConfig {
  const def = getAgent(ctx.tenantId, ctx.agentId);
  const { skills, tools } = resolveAgent(ctx.tenantId, def);
  return {
    allTools: buildAllTools(ctx, opts),
    activeToolNames: tools,
    skillNames: skills,
    systemPrompt: def.systemPrompt,
    def,
  };
}
