/**
 * 把 pi 的 AgentSessionEvent 映射为发给浏览器的 SSE 事件。
 * 带 toolCallId，前端据此把「思考/文本/工具调用+结果」按顺序拼成完整执行轨迹。
 */
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AssetDetails } from "./tools/assetDetails.js";

export type ClientEvent =
  | { type: "token"; text: string }
  | { type: "thinking"; text: string }
  /**
   * `arg` 是拼气泡标题用的**短标识**（搜索词/路径）；`args` 是**完整入参**的 JSON 文本，
   * 前端折叠展示。两者分开而不是让前端从 args 里现算：标题那份要按工具语义挑字段
   * （见 toolArg），塞进标题的规则不该跟着排查用的原始入参走。
   */
  | { type: "tool_start"; id: string; tool: string; arg?: string; args?: string }
  | { type: "script"; id: string; prompt: string; params?: Record<string, unknown> }
  | {
      type: "progress";
      id: string;
      kind?: string;
      percent?: number;
      status?: string;
      message?: string;
      wfInit?: AssetDetails["wfInit"];
      wfNode?: AssetDetails["wfNode"];
    }
  | { type: "video"; id: string; localUrl: string; prompt?: string; params?: Record<string, unknown> }
  | { type: "image"; id: string; localUrl: string; prompt?: string }
  | { type: "audio"; id: string; localUrl: string }
  | { type: "products"; id: string; products: unknown[] }
  | { type: "script_matched"; id: string; script: NonNullable<AssetDetails["script"]> }
  | { type: "tool_end"; id: string; isError: boolean; resultText?: string; ms?: number; atMs?: number }
  | { type: "error"; id?: string; message: string }
  // 分阶段耗时（见 turnTiming.ts）：段结束时补发，前端挂到最后一个同 kind 的 part 上。
  // ttftMs 只给 text（首字延迟）；atMs 是本段结束相对轮起点的偏移，供前端画时间条定位。
  // 老会话没有这个事件，前端不显示徽章/时间条即可。
  | { type: "phase"; kind: "thinking" | "text"; ms: number; ttftMs?: number; atMs?: number }
  /**
   * 一次**模型调用**的 token 消耗（不是一轮）。一轮里模型可能被调用多次
   * （想→调工具→拿到结果再想），每次各有各的账，累加才是本轮总量。
   * cacheRead 单列：命中缓存的部分计价低得多，混进 input 会让成本看起来虚高。
   */
  | {
      type: "usage";
      input: number;
      output: number;
      cacheRead?: number;
      reasoning?: number;
      total?: number;
    }
  | { type: "done"; ms?: number };

const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";

/** 把流式正文中可能跨块的 <think> 标签拆为独立的思考事件。 */
export class ThinkSplitter {
  private inThink = false;
  private buf = "";

  /** 尾巴是不是某个标签的**真前缀**（如 `<thi`）——是就得留着等下一块 */
  private static danglingPrefix(s: string, tag: string): number {
    const max = Math.min(s.length, tag.length - 1);
    for (let n = max; n > 0; n--) {
      if (s.endsWith(tag.slice(0, n))) return n;
    }
    return 0;
  }

  /** 喂一段正文增量，产出 0..n 个 token/thinking 事件 */
  feed(delta: string): ClientEvent[] {
    this.buf += delta;
    const out: ClientEvent[] = [];
    for (;;) {
      const tag = this.inThink ? THINK_CLOSE : THINK_OPEN;
      const i = this.buf.indexOf(tag);
      if (i >= 0) {
        const head = this.buf.slice(0, i);
        if (head) out.push({ type: this.inThink ? "thinking" : "token", text: head });
        this.buf = this.buf.slice(i + tag.length);
        this.inThink = !this.inThink;
        continue;
      }
      // 没有完整标签：把「可能是标签前缀」的尾巴留在缓冲里，其余照发
      const keep = ThinkSplitter.danglingPrefix(this.buf, tag);
      const emit = this.buf.slice(0, this.buf.length - keep);
      if (emit) out.push({ type: this.inThink ? "thinking" : "token", text: emit });
      this.buf = this.buf.slice(this.buf.length - keep);
      return out;
    }
  }

  /** 流结束：缓冲里剩什么都发出去，不吞内容 */
  flush(): ClientEvent[] {
    if (!this.buf) return [];
    const out: ClientEvent[] = [{ type: this.inThink ? "thinking" : "token", text: this.buf }];
    this.buf = "";
    return out;
  }

  /**
   * 包一层 mapEvent：只有正文增量走分流，其余事件原样透传。
   * 端点若本来就分离了 reasoning（发 thinking_delta），这里不经手，行为不变。
   */
  map(event: AgentSessionEvent): ClientEvent[] {
    const ame = (event as { assistantMessageEvent?: { type?: string; delta?: unknown } })
      .assistantMessageEvent;
    if (
      (event as { type?: string }).type === "message_update" &&
      ame?.type === "text_delta" &&
      typeof ame.delta === "string"
    ) {
      return this.feed(ame.delta);
    }
    return mapEvent(event);
  }
}

/** 将单个 pi 事件转成 0..n 个客户端事件 */
export function mapEvent(event: AgentSessionEvent): ClientEvent[] {
  switch (event.type) {
    case "message_update": {
      const ame = (event as any).assistantMessageEvent;
      if (ame?.type === "text_delta" && typeof ame.delta === "string") {
        return [{ type: "token", text: ame.delta }];
      }
      if (ame?.type === "thinking_delta" && typeof ame.delta === "string") {
        return [{ type: "thinking", text: ame.delta }];
      }
      return [];
    }
    case "tool_execution_start": {
      const e = event as any;
      // 给前端一个「这次调用在干什么」的短标识：read=目标路径（显示"加载技能/读取参考"）、
      // 搜索类=搜索词（否则气泡只有"调用工具 · 商品搜索"，看不出搜的是什么）
      const arg = toolArg(e.toolName, e.args);
      const out: ClientEvent[] = [
        { type: "tool_start", id: e.toolCallId, tool: e.toolName, arg, args: toolArgsDump(e.args) },
      ];
      if (e.toolName === "generate_video" && typeof e.args?.prompt === "string") {
        const { prompt, ...params } = e.args;
        out.push({ type: "script", id: e.toolCallId, prompt, params });
      }
      return out;
    }
    case "tool_execution_update": {
      const e = event as any;
      const d = e.partialResult?.details as AssetDetails | undefined;
      if (!d) return [];
      return [
        {
          type: "progress",
          id: e.toolCallId,
          kind: d.kind,
          percent: d.percent,
          status: d.status,
          message: d.message,
          wfInit: d.wfInit,
          wfNode: d.wfNode,
        },
      ];
    }
    // 一次模型调用结束：把它的 token 账单推给前端。
    // 取 message_end 而不是 agent_end：后者只在整轮收尾时来一次，拿不到"每次调用各花多少"。
    // 老会话/换 provider 可能没有 usage，缺了就不发（前端不显示徽章，不要显示 0 误导人）。
    case "message_end": {
      const u = (event as any).message?.usage;
      if (!u || typeof u.input !== "number" || typeof u.output !== "number") return [];
      const ev: ClientEvent = { type: "usage", input: u.input, output: u.output };
      if (typeof u.cacheRead === "number" && u.cacheRead > 0) ev.cacheRead = u.cacheRead;
      if (typeof u.reasoning === "number" && u.reasoning > 0) ev.reasoning = u.reasoning;
      if (typeof u.totalTokens === "number") ev.total = u.totalTokens;
      return [ev];
    }
    case "tool_execution_end": {
      const e = event as any;
      const id = e.toolCallId as string;
      const out: ClientEvent[] = [];
      let resultText: string | undefined;
      if (e.isError) {
        out.push({ type: "error", id, message: e.result?.content?.[0]?.text ?? "工具执行失败" });
      } else {
        const d = e.result?.details as (AssetDetails & { products?: unknown[] }) | undefined;
        if (d?.localUrl) {
          if (d.kind === "image") out.push({ type: "image", id, localUrl: d.localUrl, prompt: d.prompt });
          else if (d.kind === "audio") out.push({ type: "audio", id, localUrl: d.localUrl });
          else out.push({ type: "video", id, localUrl: d.localUrl, prompt: d.prompt, params: d.params });
        }
        // 商品搜索：把结构化商品明细转发给前端渲染商品卡（按 itemId 存库，供 ::product{} 引用）
        if (Array.isArray(d?.products) && d.products.length) {
          out.push({ type: "products", id, products: d.products });
        }
        // pick_script：匹配结果单独发一帧，前端渲染成可推翻的「已匹配剧本」回执卡。
        // 工具返回的正文（剧本全文）是给模型的，不该原样铺在对话里。
        if (d?.script) {
          out.push({ type: "script_matched", id, script: d.script });
        }
        // 工具返回的文本（供前端折叠展示，如商品明细、查询结果）。
        // pick_script 除外：它返回的是剧本全文（给模型的执行依据），对话里已有回执卡，
        // 再折叠一份千余字的正文只是噪音。
        if (!d?.script) {
          resultText = (e.result?.content ?? [])
            .filter((c: any) => c?.type === "text")
            .map((c: any) => c.text ?? "")
            .join("\n")
            .trim() || undefined;
        }
      }
      out.push({ type: "tool_end", id, isError: !!e.isError, resultText });
      return out;
    }
    // 转发模型重试状态，以便用户看到进度。
    case "auto_retry_start": {
      const e = event as any;
      return [
        {
          type: "token",
          text: `\n\n> ⚠️ 模型请求失败（${describeModelError(e.errorMessage)}），正在重试 ${e.attempt}/${e.maxAttempts}…\n\n`,
        },
      ];
    }
    case "agent_end": {
      const e = event as any;
      if (e.willRetry) return []; // 还要重试，交给 auto_retry_start 提示
      const failed = (e.messages ?? [])
        .filter((m: any) => m?.role === "assistant" && m?.stopReason === "error")
        .pop();
      if (!failed) return [];
      return [{ type: "error", message: `模型请求失败：${describeModelError(failed.errorMessage)}` }];
    }
    default:
      return [];
  }
}

/** 单个字符串值超这个长度就截断（base64 图、长 prompt 会把折叠面板撑到没法看） */
const ARG_VAL_MAX = 400;
/** 整份入参的上限。超了截断并标注，别为了排查把会话体积撑爆（会存进 localStorage） */
const ARG_DUMP_MAX = 4000;

/**
 * tool_start 的 `args`：**完整入参**的 JSON 文本，前端折叠展示，用来排查
 * 「模型到底传了什么」——只看气泡标题上那个短标识时，参数名写错、limit 传了字符串、
 * 关键词被拼成整句这类问题一律看不出来。
 *
 * 两道截断，都会在文本里留下痕迹而不是静默丢：
 *   1. 单个字符串值 > ARG_VAL_MAX → 截断并标出原长度（base64 data URL、整段脚本 prompt）；
 *   2. 整份 > ARG_DUMP_MAX → 尾部截断并标注。
 * 第 2 道是必须的：这份文本会跟着会话进 localStorage，不封顶会挤爆配额
 * （见 store.saveConv 的降级逻辑）。
 */
function toolArgsDump(args: Record<string, unknown> | undefined): string | undefined {
  if (!args || typeof args !== "object" || !Object.keys(args).length) return undefined;
  try {
    const shorten = (_k: string, v: unknown): unknown =>
      typeof v === "string" && v.length > ARG_VAL_MAX
        ? `${v.slice(0, ARG_VAL_MAX)}…（共 ${v.length} 字，已截断）`
        : v;
    const s = JSON.stringify(args, shorten, 2);
    if (!s) return undefined;
    return s.length > ARG_DUMP_MAX ? `${s.slice(0, ARG_DUMP_MAX)}\n…（入参过长，已截断）` : s;
  } catch {
    return undefined; // 循环引用之类：宁可不显示，也不能让整条 SSE 挂掉
  }
}

/** tool_start 的 arg：前端拿它拼工具气泡标题。只透短标识，别把整个入参倒出去。 */
function toolArg(toolName: string, args: Record<string, unknown> | undefined): string | undefined {
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  /** 搜索词才截断（防超长 query 撑爆标题）；**路径不能截**——前端要靠尾部拿文件名、
   *  还要用 `.pi/skills/<name>/SKILL.md` 这类正则认出"加载技能/读取参考"，截了全废。 */
  const clamp = (s?: string) => (s && s.length > 60 ? `${s.slice(0, 60)}…` : s);
  if (toolName === "read") return str(args?.path);
  if (toolName === "web_search") return clamp(str(args?.query));
  /**
   * 搜索/查询类一律显示检索词。原来只认 `search_products` 这一个名字，
   * 桥接进来的 product-search-v2 / scene_knowledge_query / order_search 都落到最后
   * return undefined，气泡上只有「调用工具」，看不出在搜什么。
   * 改成按**参数名**认：这类工具的检索词无非 keyword / query / searchKey 三种叫法。
   */
  const kw = clamp(str(args?.keyword) ?? str(args?.query) ?? str(args?.searchKey));
  if (kw) return kw;
  // 没关键词 = 按 itemId 直查明细，报个数量比报 id 有用
  const ids = Array.isArray(args?.item_ids)
    ? args.item_ids.length
    : Array.isArray(args?.itemList)
      ? args.itemList.length
      : Array.isArray(args?.orderIds)
        ? args.orderIds.length
        : 0;
  if (ids) return `${ids} 条`;
  return str(args?.itemId) ? `商品 ${str(args?.itemId)}` : undefined;
}

/** 给模型侧错误补一句最可能的成因，省得用户只看到「Request timed out.」无从下手 */
function describeModelError(raw: unknown): string {
  const msg = typeof raw === "string" && raw.trim() ? raw.trim() : "未知错误";
  if (/timed?\s*out|timeout/i.test(msg)) {
    return `${msg}（多为单轮请求体过大——常见于 read 了大图：图片会留在上下文里、之后每轮都重发）`;
  }
  if (/context|token|too\s*long|length/i.test(msg)) {
    return `${msg}（上下文超限，建议新开会话或少读大文件/大图）`;
  }
  return msg;
}
