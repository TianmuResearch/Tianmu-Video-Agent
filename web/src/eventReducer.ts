/**
 * 「服务端事件 → 助手消息 parts」的归约逻辑。
 *
 * 实时流（App.tsx 的 streamChat 回调）与断线恢复（recoverFromServer 重放服务端落盘事件）
 * 共用这一套 reducer，保证两条路径产出的 parts 完全一致、零漂移。
 *
 * products 事件有副作用（写商品库），故用回调 onProducts 外置，避免本模块依赖 store。
 */
import type { TokenUsage, MsgPart } from "./types";
import type { ProductItem, ServerEvent } from "./api";

/** 追加文本/思考增量：若末尾同类型则拼接，否则新起一段（保证时间线顺序） */
export function appendDelta(parts: MsgPart[], kind: "text" | "thinking", text: string): MsgPart[] {
  const last = parts[parts.length - 1];
  if (last && last.kind === kind) {
    return [...parts.slice(0, -1), { ...last, text: last.text + text }];
  }
  return [...parts, { kind, text }];
}

/**
 * 把耗时打到最后一个同类型片段上。
 * 服务端在一段结束时才补发 phase 事件，此刻该段的 part 必然已经存在且是最后一个同类型的，
 * 所以从尾部倒着找第一个匹配的即可。
 */
function stampLast(parts: MsgPart[], kind: "text" | "thinking", patch: Record<string, number>): MsgPart[] {
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i].kind === kind) {
      const next = [...parts];
      next[i] = { ...next[i], ...patch } as MsgPart;
      return next;
    }
  }
  return parts;
}

/** 更新某个工具调用片段 */
export function updTool(
  parts: MsgPart[],
  id: string,
  fn: (p: Extract<MsgPart, { kind: "tool" }>) => MsgPart,
): MsgPart[] {
  return parts.map((p) => (p.kind === "tool" && p.id === id ? fn(p) : p));
}

/** 累加一轮里多次模型调用的 token（一轮可能调用多次，不能覆盖） */
function sumUsage(a: TokenUsage | undefined, b: TokenUsage): TokenUsage {
  if (!a) return b;
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: (a.cacheRead ?? 0) + (b.cacheRead ?? 0) || undefined,
    reasoning: (a.reasoning ?? 0) + (b.reasoning ?? 0) || undefined,
    total: (a.total ?? 0) + (b.total ?? 0) || undefined,
  };
}

/**
 * 把单个事件应用到 parts 上，返回新 parts。
 * - hitAsset：产生了视频/图片/音频（调用方据此刷新作品库）。
 * - msgError：消息级错误（无工具 id 的 error 事件）；调用方把它写到 ChatMessage.error。
 * - turnMs：本轮总耗时（done 事件带）；调用方把它写到 ChatMessage.ms。
 * - addUsage：本次模型调用的 token 账单；调用方**累加**到 ChatMessage.usage
 *   （一轮里模型可能被调用多次，不能直接覆盖）。
 */
export { sumUsage };

export function reduceEvent(
  parts: MsgPart[],
  ev: ServerEvent,
  onProducts?: (products: ProductItem[]) => void,
): {
  parts: MsgPart[];
  hitAsset: boolean;
  msgError?: string;
  turnMs?: number;
  addUsage?: TokenUsage;
} {
  switch (ev.type) {
    case "token":
      return { parts: appendDelta(parts, "text", ev.text), hitAsset: false };
    case "thinking":
      return { parts: appendDelta(parts, "thinking", ev.text), hitAsset: false };
    case "tool_start":
      return {
        parts: [
          ...parts,
          { kind: "tool", id: ev.id, tool: ev.tool, arg: ev.arg, args: ev.args, status: "running" },
        ],
        hitAsset: false,
      };
    case "script":
      return { parts: updTool(parts, ev.id, (p) => ({ ...p, script: ev.prompt })), hitAsset: false };
    case "progress":
      return {
        parts: updTool(parts, ev.id, (p) => {
          const next = { ...p, percent: ev.percent, message: ev.message };
          // 工作流骨架：预铺全部节点为「待执行」
          if (ev.wfInit) {
            next.workflow = {
              nodes: ev.wfInit.nodes.map((n) => ({ ...n, status: "pending" as const })),
            };
          }
          // 工作流单节点状态变更：更新对应节点（running/done/失败 + 产物缩略图）
          if (ev.wfNode && next.workflow) {
            const u = ev.wfNode;
            next.workflow = {
              nodes: next.workflow.nodes.map((n) =>
                n.id === u.id
                  ? { ...n, status: u.status, message: u.message, outputUrl: u.outputUrl, outputKind: u.outputKind }
                  : n,
              ),
            };
          }
          return next;
        }),
        hitAsset: false,
      };
    case "video":
      return {
        parts: updTool(parts, ev.id, (p) => ({ ...p, video: { localUrl: ev.localUrl, prompt: ev.prompt, params: ev.params } })),
        hitAsset: true,
      };
    case "image":
      return {
        parts: updTool(parts, ev.id, (p) => ({ ...p, images: [...(p.images ?? []), ev.localUrl] })),
        hitAsset: true,
      };
    case "audio":
      return {
        parts: updTool(parts, ev.id, (p) => ({ ...p, audios: [...(p.audios ?? []), ev.localUrl] })),
        hitAsset: true,
      };
    case "products": {
      onProducts?.(ev.products); // 先入库，卡片渲染时按 itemId 查
      // 再把命中的 id 挂到发起搜索的那个工具气泡上（ev.id 就是 toolCallId），
      // 让气泡默认展示商品卡而不是一坨原始文本
      const ids = ev.products.map((p) => String(p.itemId)).filter(Boolean);
      return {
        parts: ids.length
          ? updTool(parts, ev.id, (p) => ({ ...p, productIds: [...(p.productIds ?? []), ...ids] }))
          : parts,
        hitAsset: false,
      };
    }
    case "script_matched": {
      // 回执卡是本轮的定调信息，去重后独立成段（不挂在 tool part 上）：
      // pick_script 的工具气泡讲"调了什么"，回执卡讲"用哪条剧本、凭什么"，是两件事。
      const dup = parts.some((p) => p.kind === "script" && p.script.name === ev.script.name);
      return { parts: dup ? parts : [...parts, { kind: "script", script: ev.script }], hitAsset: false };
    }
    case "tool_end":
      return {
        parts: updTool(parts, ev.id, (p) => ({
          ...p,
          status: ev.isError ? "error" : "done",
          resultText: ev.resultText ?? p.resultText,
          ms: ev.ms ?? p.ms,
          atMs: ev.atMs ?? p.atMs,
        })),
        hitAsset: false,
      };
    case "phase": {
      const patch: Record<string, number> = { ms: ev.ms };
      if (ev.ttftMs != null) patch.ttftMs = ev.ttftMs;
      if (ev.atMs != null) patch.atMs = ev.atMs;
      return { parts: stampLast(parts, ev.kind, patch), hitAsset: false };
    }
    case "usage": {
      // 盖到本次调用刚产出的那一段上：优先正文，没有正文（纯思考后直接调工具）就盖思考。
      // 同时把它累加进轮总量——一轮可能调用模型多次，各有各的账。
      const u = { input: ev.input, output: ev.output, cacheRead: ev.cacheRead,
                  reasoning: ev.reasoning, total: ev.total };
      const hasText = parts.some((p) => p.kind === "text");
      return {
        parts: stampLast(parts, hasText ? "text" : "thinking", { usage: u } as never),
        hitAsset: false,
        addUsage: u,
      };
    }
    case "done":
      return { parts, hitAsset: false, turnMs: ev.ms };
    case "error":
      // 带工具 id → 标记该工具失败；否则是消息级错误，交给调用方写到 ChatMessage.error
      if (ev.id) {
        return { parts: updTool(parts, ev.id, (p) => ({ ...p, status: "error", error: ev.message })), hitAsset: false };
      }
      return { parts, hitAsset: false, msgError: ev.message };
    default:
      return { parts, hitAsset: false };
  }
}
