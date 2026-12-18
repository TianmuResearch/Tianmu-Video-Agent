/**
 * 可选的 agentic 模型目录（叶子模块，不 import 任何项目模块）。
 *
 * 规格串格式 `<provider>/<modelId>`，与 `AGENT_MODEL` 一致（agent.ts 的 parseModelSpec）。
 * OpenRouter 的 slug 自带一层斜杠，所以是三段：`openrouter/z-ai/glm-5.2`——
 * parseModelSpec 只切第一个斜杠，后面整段当 modelId，正好对得上。
 *
 * 这份表只是**下拉候选**，不是白名单：界面允许填任意规格串，保存时由 /api/agents 现场解析校验，
 * 解析不了才拒。这样 OpenRouter 上新模型不用改代码就能用。
 */
export interface ModelOption {
  /** 规格串，存进 AgentDef.model */
  id: string;
  label: string;
  /** 一句话选型提示 */
  note: string;
}

/** 未在智能体上指定模型时的兜底（也是 AGENT_MODEL 的默认值） */
export const DEFAULT_MODEL_SPEC = "moonshot/kimi-k3";

export const MODEL_OPTIONS: ModelOption[] = [
  {
    id: DEFAULT_MODEL_SPEC,
    label: "Kimi K3",
    note: "通过 Moonshot API 调用，需配置 MOONSHOT_API_KEY。",
  },
  {
    id: "openrouter/z-ai/glm-5.2",
    label: "GLM-5.2",
    note: "通过 OpenRouter 调用，需配置 OPENROUTER_API_KEY。",
  },
  {
    id: "openrouter/z-ai/glm-5.1",
    label: "GLM-5.1",
    note: "通过 OpenRouter 调用，需配置 OPENROUTER_API_KEY。",
  },
  {
    id: "openrouter/deepseek/deepseek-v4-flash",
    label: "DeepSeek V4 Flash",
    note: "通过 OpenRouter 调用，需配置 OPENROUTER_API_KEY。",
  },
  {
    id: "openrouter/deepseek/deepseek-v4-pro",
    label: "DeepSeek V4 Pro",
    note: "通过 OpenRouter 调用，需配置 OPENROUTER_API_KEY。",
  },
  {
    id: "openrouter/qwen/qwen3.6-35b-a3b",
    label: "Qwen3.6 35B-A3B",
    note: "通过 OpenRouter 调用，需配置 OPENROUTER_API_KEY。",
  },
  {
    id: "openrouter/qwen/qwen3.8-27b",
    label: "Qwen3.8 27B",
    note: "通过 OpenRouter 调用，需配置 OPENROUTER_API_KEY。",
  },
  {
    id: "openrouter/qwen/qwen3.8-max",
    label: "Qwen3.8 Max",
    note: "通过 OpenRouter 调用，需配置 OPENROUTER_API_KEY。",
  },
];
