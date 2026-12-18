/**
 * memory_search / memory_get / memory_write / memory_update_canvas。
 *
 * 存储见 ../memory.ts（按租户隔离的 append-only JSONL）。
 *
 * **诚实声明**：这里没有向量检索，search 是关键词打分。工具描述里写明了这一点——
 * 假装有语义检索，模型会把"搜不到"当成"用户没说过"，从而跳过本该追问的步骤。
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { SCOPES, getMemory, readCanvas, searchMemory, writeCanvas, writeMemory, type MemScope } from "../memory.js";

export interface MemoryToolsConfig {
  getTenantId: () => string | undefined;
  getSessionId: () => string;
  getAgentId: () => string | undefined;
}

const brief = (m: { id: string; scope: string; type: string; importance: number; ts: number; content: string }, cut = 0) => ({
  id: m.id,
  scope: m.scope,
  type: m.type,
  importance: m.importance,
  at: new Date(m.ts).toISOString(),
  content: cut && m.content.length > cut ? m.content.slice(0, cut) + "…" : m.content,
});

export function createMemorySearchTool(c: MemoryToolsConfig) {
  return defineTool({
    name: "memory_search",
    label: "检索记忆",
    description:
      "按关键词检索已记住的偏好、事实、指令。scope 可选 task/agent/session/user/all（user = 该用户跨会话）。" +
      "⚠️ 本实现是**关键词匹配，不是语义检索**：搜不到不等于用户没说过，别据此断定「无偏好」。",
    promptSnippet: "memory_search: 关键词检索用户偏好/事实（非语义检索）",
    parameters: Type.Object({
      query: Type.String({ description: "检索词。会按空白与标点切片做子串匹配。" }),
      scope: Type.Optional(Type.String({ description: "task / agent / session / user / all。默认 all。" })),
      top_k: Type.Optional(Type.Integer({ description: "最多返回几条，默认 5。" })),
      result_mode: Type.Optional(
        Type.String({ description: "parent（默认，整条）/ chunk / hybrid。本实现没有 chunk 机制，后两者退化为长内容截断。" }),
      ),
    }),
    async execute(_id, p) {
      const rows = searchMemory(c.getTenantId(), p.query, {
        scope: (p.scope as MemScope | "all") || "all",
        topK: p.top_k,
        sessionId: c.getSessionId(),
        agentId: c.getAgentId(),
      });
      const cut = p.result_mode && p.result_mode !== "parent" ? 200 : 0;
      const text = rows.length
        ? JSON.stringify(rows.map((m) => brief(m, cut)), null, 2)
        : "没有匹配的记忆。注意：这是关键词匹配，搜不到不代表用户没提过——需要时直接问用户。";
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}

export function createMemoryGetTool(c: MemoryToolsConfig) {
  return defineTool({
    name: "memory_get",
    label: "读取记忆",
    description: "按 id 取一条记忆的完整内容（id 来自 memory_search 的结果）。",
    promptSnippet: "memory_get: 按 id 取记忆全文",
    parameters: Type.Object({ id: Type.String({ description: "memory_search 返回的 id。" }) }),
    async execute(_id, p) {
      const m = getMemory(c.getTenantId(), p.id);
      return {
        content: [{ type: "text", text: m ? JSON.stringify(brief(m), null, 2) : `没有 id 为 ${p.id} 的记忆` }],
        details: {},
      };
    },
  });
}

export function createMemoryWriteTool(c: MemoryToolsConfig) {
  return defineTool({
    name: "memory_write",
    label: "写入记忆",
    description:
      "记住一条偏好、事实、指令或决定，供之后召回。scope：user = 该用户跨会话长期有效；" +
      "session = 只在本次会话；agent = 只对当前智能体；task = 本次任务临时。" +
      "只记**用户明确表达过**的内容，不要把你的推测写进去。",
    promptSnippet: "memory_write: 记住用户明确说过的偏好/事实",
    promptGuidelines: ["只记用户明确说过的（预算、尺码、忌口、排除条件…），不要写推测。"],
    parameters: Type.Object({
      content: Type.String({ description: "要记住的内容。" }),
      scope: Type.String({ description: `${SCOPES.join(" / ")}。跨会话长期偏好用 user。` }),
      type: Type.Optional(Type.String({ description: "fact / preference / instruction / persona，默认 fact。" })),
      importance: Type.Optional(Type.Integer({ description: "1-10，默认 5。影响检索排序。" })),
    }),
    async execute(_id, p) {
      const m = writeMemory(c.getTenantId(), {
        scope: p.scope as MemScope,
        type: p.type || "fact",
        importance: Math.min(10, Math.max(1, p.importance ?? 5)),
        content: p.content,
        sessionId: c.getSessionId(),
        agentId: c.getAgentId(),
      });
      return { content: [{ type: "text", text: `已记住（${m.scope}/${m.type}，id=${m.id}）` }], details: {} };
    },
  });
}

export function createMemoryCanvasTool(c: MemoryToolsConfig) {
  return defineTool({
    name: "memory_update_canvas",
    label: "更新任务画布",
    description:
      "更新本次会话的任务画布（mermaid）。updates[] 与 new_canvas_mermaid **二选一**，同时给会报错——" +
      "两者语义冲突（增量 vs 整体替换），猜一个只会写坏画布。",
    promptSnippet: "memory_update_canvas: 更新任务画布（mermaid）",
    parameters: Type.Object({
      updates: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()), { description: "结构化节点更新（增量）。" })),
      new_canvas_mermaid: Type.Optional(Type.String({ description: "整份画布替换（与 updates 互斥）。" })),
    }),
    async execute(_id, p) {
      const hasU = Array.isArray(p.updates) && p.updates.length > 0;
      const hasN = typeof p.new_canvas_mermaid === "string" && p.new_canvas_mermaid.trim().length > 0;
      if (hasU && hasN) throw new Error("updates 与 new_canvas_mermaid 只能给一个（一个是增量、一个是整体替换）");
      if (!hasU && !hasN) throw new Error("要么给 updates，要么给 new_canvas_mermaid");
      const tenant = c.getTenantId();
      const sid = c.getSessionId();
      if (hasN) {
        writeCanvas(tenant, sid, p.new_canvas_mermaid!);
        return { content: [{ type: "text", text: "画布已整体替换" }], details: {} };
      }
      // 增量：本实现不解析 mermaid 语法树，把更新以注释块追加在画布末尾，保留可读的变更轨迹
      const cur = readCanvas(tenant, sid) || "graph TD\n";
      const add = p.updates!.map((u) => `%% update ${JSON.stringify(u)}`).join("\n");
      writeCanvas(tenant, sid, `${cur.trimEnd()}\n${add}\n`);
      return { content: [{ type: "text", text: `画布已追加 ${p.updates!.length} 条更新` }], details: {} };
    },
  });
}
