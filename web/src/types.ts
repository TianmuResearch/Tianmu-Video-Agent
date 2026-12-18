/** 智能体 id：内置默认体是 "aigc-agent"，其余为租户自建（服务端 agenthub 维护） */
export type AgentId = string;

export interface ConvIndexEntry {
  id: string;
  /** 属于哪个智能体（老数据里可能是已下线的 "shopping-agent"，取不到定义时回落默认体） */
  agentId: AgentId;
  title: string;
  updatedAt: number;
  /** 创建时间：侧栏按它排序，位置固定不随活跃度跳动（老数据没有则回落 updatedAt） */
  createdAt?: number;
}

export interface Conversation {
  id: string;
  agentId: AgentId;
  title: string;
  updatedAt: number;
  createdAt?: number;
  messages: ChatMessage[];
}

export interface VideoResult {
  localUrl: string;
  prompt?: string;
  params?: Record<string, unknown>;
}

/** execute_workflow 的单节点可视化状态（骨架 deps + 入参 + 运行态 + 产物缩略图） */
export interface WorkflowNodeState {
  id: string;
  type: string;
  deps: string[];
  status: "pending" | "running" | "done" | "failed";
  message?: string;
  outputUrl?: string;
  outputKind?: "image" | "audio" | "video";
  /** 该节点入参（prompt/text/引用等），供点开预览输入 */
  input?: Record<string, unknown>;
}

/** 助手消息的有序轨迹片段：思考 / 文本 / 剧本回执 / 工具调用（含参数、进度、结果） */
/** 一次模型调用的 token 账单（服务端 usage 事件给）。cacheRead 单列——命中缓存计价低得多 */
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead?: number;
  reasoning?: number;
  total?: number;
}

export type MsgPart =
  /** ms/ttftMs/atMs 由服务端 phase 事件补上（老会话没有 → 不显示徽章与时间条）。atMs=结束偏移 */
  | { kind: "thinking"; text: string; ms?: number; ttftMs?: number; atMs?: number; usage?: TokenUsage }
  | { kind: "text"; text: string; ms?: number; ttftMs?: number; atMs?: number; usage?: TokenUsage }
  /** 「已匹配剧本」回执：让自动匹配的结果可见、可推翻 */
  | { kind: "script"; script: import("./api").MatchedScript }
  | {
      kind: "tool";
      id: string;
      tool: string;
      /** read 工具的目标路径（用于显示"加载技能/读取参考"） */
      arg?: string;
      /** 完整入参的 JSON 文本，气泡里折叠展示（服务端已按长度截断，见 sse.ts 的 toolArgsDump） */
      args?: string;
      status: "running" | "done" | "error";
      percent?: number;
      message?: string;
      /** 生成视频时的完整脚本 prompt */
      script?: string;
      /** 工具返回的文本（可折叠展示） */
      resultText?: string;
      video?: VideoResult;
      images?: string[];
      audios?: string[];
      /** execute_workflow 的节点可视化状态（A：清单 + 缩略图；B：依赖图） */
      workflow?: { nodes: WorkflowNodeState[] };
      error?: string;
      /** 本次工具调用耗时（tool_start → tool_end，服务端算） */
      ms?: number;
      /** 结束时刻相对轮起点的偏移（并行工具靠它才能画出真实重叠） */
      atMs?: number;
      /**
       * 商品搜索命中的 itemId 列表，气泡里直接渲染成商品卡。
       * 只存 id 不存明细：明细在 productStore 里已有 localStorage 快照，
       * 再存一份会把会话体积翻几倍。
       */
      productIds?: string[];
    };

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  /** 用户消息文本；助手消息主要用 parts（text 作兜底/历史） */
  text: string;
  /** 用户消息附带的商品图（data URL） */
  image?: string;
  /** 用户消息附带的参考视频（/media URL，上传拆解用） */
  video?: string;
  /** 助手消息的有序执行轨迹 */
  parts?: MsgPart[];
  error?: string;
  /** 本轮总耗时（服务端在 done 事件上给，含各段之和 + 段间开销） */
  ms?: number;
  /** 本轮 token 总量 = 各次模型调用之和（一轮可能调用多次） */
  usage?: TokenUsage;
}
