/**
 * 一轮对话的分阶段计时。
 *
 * 为什么在服务端算而不是前端按事件到达时间算：eventLog 的 `ev` 记录不带时间戳
 * （只有 `turn` 记录有 ts），断线重连走 /api/session/:id/attach 时事件是**瞬间灌回**的，
 * 前端按到达时间算出来全是 0。把耗时嵌进事件本身，重放才能拿到和实时完全一样的数字。
 *
 * 相变判定只依赖一定会有的 `*_delta` 与工具 start/end——pi 类型里虽然还有
 * `text_start/_end`、`thinking_start/_end`，但那是「流应当发出」的约定，换 provider
 * 未必真发，拿它当必需条件会静默失准。
 *
 * 各段起点取「上一段的终点」而不是「本段第一个 delta 的时刻」：这样各段首尾相接、
 * 加起来正好等于轮总计，数字才对得上账（模型思考前的等待也才不会凭空消失）。
 */
import type { ClientEvent } from "./sse.js";

type PhaseKind = "thinking" | "text";

interface Phase {
  kind: PhaseKind;
  /** 本段起点 = 上一段终点 */
  startedAt: number;
  /** 本段第一个 delta 到达的时刻（用于算 TTFT） */
  firstDeltaAt: number;
  /** 本段最后一个 delta 到达的时刻 */
  lastDeltaAt: number;
  /** 是否是所在「段」里的第一个阶段（只有它的等待才算 TTFT） */
  isFirstInSegment: boolean;
}

export class TurnTiming {
  private readonly toolStart = new Map<string, number>();
  private phase: Phase | null = null;
  /** 上一阶段结束的时刻；初值 = 轮开始 */
  private lastBoundary: number;
  /**
   * 「段」起点：轮开始，或上一批工具跑完。**思考↔正文的相变不重置它**。
   * TTFT 要按段算：相变恰好发生在第一个 text delta 到达的瞬间，按阶段算永远是 0。
   * 段内第一个 delta（通常是思考）才是真正的模型首字延迟。
   */
  private segmentStart: number;
  /** 本段是否已经出过阶段（用于只给段内第一段打 TTFT） */
  private segmentHasPhase = false;

  constructor(private readonly turnStartMs: number) {
    this.lastBoundary = turnStartMs;
    this.segmentStart = turnStartMs;
  }

  /**
   * 喂一个原始 pi 事件，返回需要**额外补发**的客户端事件（目前只有 phase）。
   * mapEvent 保持纯函数，不掺计时。
   */
  onEvent(event: { type: string; [k: string]: unknown }, now = Date.now()): ClientEvent[] {
    switch (event.type) {
      case "message_update": {
        const ame = (event as any).assistantMessageEvent;
        const kind: PhaseKind | null =
          ame?.type === "text_delta" ? "text" : ame?.type === "thinking_delta" ? "thinking" : null;
        if (!kind) return [];
        if (this.phase && this.phase.kind !== kind) {
          const closed = this.close(now);
          this.open(kind, now);
          return closed;
        }
        if (!this.phase) this.open(kind, now);
        else this.phase.lastDeltaAt = now;
        return [];
      }
      case "tool_execution_start": {
        const id = String((event as any).toolCallId ?? "");
        const closed = this.close(now);
        if (id) this.toolStart.set(id, now);
        return closed;
      }
      case "tool_execution_end": {
        // 工具耗时由 index.ts 取走后补到 tool_end 事件上（见 takeToolMs）。
        // 工具跑完 = 新一段的起点：之后模型重新开始想，那次等待才是新的首字延迟。
        this.lastBoundary = now;
        this.segmentStart = now;
        this.segmentHasPhase = false;
        return [];
      }
      default:
        return [];
    }
  }

  /** 取某次工具调用的耗时并释放（未记录到 start 则返回 undefined，不猜） */
  takeToolMs(toolCallId: string, now = Date.now()): number | undefined {
    const t = this.toolStart.get(toolCallId);
    if (t == null) return undefined;
    this.toolStart.delete(toolCallId);
    return now - t;
  }

  /** 轮结束：收口尚未闭合的阶段 */
  finish(now = Date.now()): ClientEvent[] {
    return this.close(now);
  }

  private open(kind: PhaseKind, now: number) {
    this.phase = {
      kind,
      startedAt: this.lastBoundary,
      firstDeltaAt: now,
      lastDeltaAt: now,
      isFirstInSegment: !this.segmentHasPhase,
    };
    this.segmentHasPhase = true;
  }

  private close(now: number): ClientEvent[] {
    const p = this.phase;
    this.phase = null;
    this.lastBoundary = now;
    if (!p) return [];
    const ev: ClientEvent = {
      type: "phase",
      kind: p.kind,
      // 用 now 而非 lastDeltaAt 作终点：段与段首尾相接，累加才等于轮总计
      ms: Math.max(0, now - p.startedAt),
      // 记录相对开始时间，便于在时间轴上并列显示并行工具。
      atMs: Math.max(0, now - this.turnStartMs),
    };
    // TTFT 只打给「段内第一个阶段」——那一段的等待才是模型真正的首字延迟。
    // 无思考的轮里它落在正文上（经典 TTFT）；有思考的轮里落在思考上，
    // 因为那时模型吐出的第一个字本来就是思考。给后续阶段打只会得到恒 0。
    if (p.isFirstInSegment) {
      const ttft = Math.max(0, p.firstDeltaAt - this.segmentStart);
      if (ttft >= 50) ev.ttftMs = ttft; // 小到没有信息量就不显示
    }
    return [ev];
  }
}
