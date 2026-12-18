import { localize } from "../language.js";
/**
 * 工作流引擎（叶子模块）：把一份声明式 DAG spec 在服务端拓扑序跑完。
 *
 * 节点类型：gen_image / tts / gen_video / concat / assemble。
 * 引用语法：$nodeId=该节点主产物；@product=会话商品图；/media·https·data=字面地址。
 * 逐拍 TTS 定时长：gen_video 的 duration_from:"$tts" 取该 TTS 实测时长（不做时间戳分段）。
 *
 * 安全边界（不给通用 ffmpeg）：
 * - 拼接类输入（concat/assemble）经 basename 归一到 mediaDir，越界取不到即报错；https 走带 SSRF 防护的 downloadToMedia。
 * - 生成类参考图（reference/first_frame/audio）经 resolveMediaRef 归一为 data URI/https。
 * - 输出文件名恒由底层原语（assembleVideo/concatVideos/provider）用 randomUUID 生成、固定落 mediaDir。
 */
import { existsSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { Type, type Static } from "typebox";
import {
  assembleVideo,
  concatVideos,
  downloadToMedia,
  probeDuration,
  trimAudio,
  type AssembleShot,
} from "../media.js";
import {
  createAudioProvider,
  createImageProvider,
  createVideoProvider,
} from "../providers/index.js";
import { resolveMediaRef } from "../tools/mediaRef.js";
import { resolveSkillAsset } from "../scripts.js";
import { logGeneration } from "../genLog.js";

// ---------------- Spec schema（typebox，供工具参数直接复用） ----------------

const ShotSchema = Type.Object({
  video: Type.String({ description: "该拍视频引用（$node 或 /media 或 https）" }),
  voice: Type.Optional(Type.String({ description: "该拍口播音频引用（可省）" })),
});

/** 节点参数：各类型共用一个宽松对象，运行时按 type 校验必填字段（与 media_edit 的扁平参数风格一致）。 */
const NodeParamsSchema = Type.Object({
  // gen_image
  prompt: Type.Optional(Type.String({ description: "gen_image/gen_video 的生成 prompt" })),
  reference: Type.Optional(Type.String({ description: "gen_image 参考图引用：@product / $node / /media / https" })),
  // tts
  text: Type.Optional(Type.String({ description: "tts 口播文本" })),
  gender: Type.Optional(Type.String({ description: "tts 音色性别 male/female" })),
  voice_id: Type.Optional(Type.String({ description: "tts 指定音色 id" })),
  // gen_video
  first_frame: Type.Optional(Type.String({ description: "gen_video 首帧图引用：$imgNode / @product / /media / https" })),
  duration_from: Type.Optional(Type.String({ description: "gen_video 时长取自某 tts 节点：$ttsNode（用其实测时长）" })),
  duration: Type.Optional(Type.Number({ description: "gen_video 显式时长秒（无 duration_from 时用）" })),
  audio: Type.Optional(Type.String({ description: "gen_video 驱动音频引用（音驱后端）：$ttsNode" })),
  generate_audio: Type.Optional(Type.Boolean({ description: "gen_video 是否自带音频；逐分镜设 false 出静音片" })),
  ratio: Type.Optional(Type.String({ description: "gen_video 画幅，默认 9:16" })),
  seed: Type.Optional(Type.Integer({ description: "随机种子" })),
  // trim_audio
  start: Type.Optional(Type.Number({ description: "trim_audio 起点秒，默认 0（配合 duration/end 切一段）" })),
  end: Type.Optional(Type.Number({ description: "trim_audio 终点秒（绝对），与 duration 二选一" })),
  // concat
  videos: Type.Optional(Type.Array(Type.String(), { description: "concat 的多段视频引用（按序，≥2）" })),
  // assemble
  shots: Type.Optional(Type.Array(ShotSchema, { description: "assemble 的逐拍 {video, voice?}（按序）" })),
  bgm: Type.Optional(Type.String({ description: "assemble 全局 BGM 引用（可省）" })),
  bgm_volume: Type.Optional(Type.Number({ description: "assemble BGM 音量 0–1，默认 0.25" })),
});

const NodeSchema = Type.Object({
  id: Type.String({ description: "节点唯一 id，供 $id 引用" }),
  type: Type.Union(
    [
      Type.Literal("gen_image"),
      Type.Literal("tts"),
      Type.Literal("gen_video"),
      Type.Literal("trim_audio"),
      Type.Literal("concat"),
      Type.Literal("assemble"),
    ],
    { description: "节点类型" },
  ),
  params: NodeParamsSchema,
});

export const WorkflowSchema = Type.Object({
  version: Type.Optional(Type.Integer({ description: "spec 版本，当前 1" })),
  output: Type.Optional(
    Type.Object({
      width: Type.Optional(Type.Integer({ description: "输出宽，默认 720" })),
      height: Type.Optional(Type.Integer({ description: "输出高，默认 1280（竖屏）" })),
      fps: Type.Optional(Type.Integer({ description: "帧率，默认 30" })),
    }),
  ),
  nodes: Type.Array(NodeSchema, { minItems: 1, description: "DAG 节点列表" }),
  result: Type.Optional(Type.String({ description: "最终成片节点：$id 或 id。省略时自动取唯一终节点（无人依赖的那个）" })),
});

export type WorkflowSpec = Static<typeof WorkflowSchema>;
export type WorkflowNode = Static<typeof NodeSchema>;

// ---------------- 引擎 ----------------

export interface EngineCtx {
  videoBackend?: string;
  productImageDataUrl?: string;
  /** 当前租户 id：解析 skill: 自带素材时优先看租户覆盖版；缺省走中心 skillhub */
  tenantId?: string;
}
export interface NodeOutput {
  fileName: string;
  filePath: string;
  kind: "image" | "audio" | "video";
  durationSec?: number;
}
export interface EngineProgress {
  completed: number; // 已完成节点数（供总进度条）
  total: number;
  nodeId: string;
  nodeType: string;
  status: "running" | "done" | "failed";
  message: string;
  /** 该节点产物 /media 地址（done 时带，供 UI 显示缩略图） */
  outputUrl?: string;
  outputKind?: "image" | "audio" | "video";
}
/** 工作流骨架（一次性，含依赖 + 入参），供前端预铺节点清单 / 画依赖图 / 预览输入 */
export interface EngineInit {
  nodes: { id: string; type: string; deps: string[]; input?: Record<string, unknown> }[];
}

/** 去掉引用前缀 $，非 $ 引用返回 undefined */
function refNodeId(v: unknown): string | undefined {
  return typeof v === "string" && v.startsWith("$") ? v.slice(1) : undefined;
}

/** 按扩展名推断产物类型（供 reuse 预置节点产物时定 kind） */
function kindFromExt(name: string): NodeOutput["kind"] {
  const ext = extname(name).toLowerCase();
  if ([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"].includes(ext)) return "image";
  if ([".wav", ".mp3", ".m4a", ".aac", ".ogg", ".flac"].includes(ext)) return "audio";
  return "video";
}

/** 递归收集 params 里所有 $node 引用（供依赖图/校验） */
function collectDeps(value: unknown, into: Set<string>): void {
  if (typeof value === "string") {
    const id = refNodeId(value);
    if (id) into.add(id);
  } else if (Array.isArray(value)) {
    for (const v of value) collectDeps(v, into);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectDeps(v, into);
  }
}

function depsOf(node: WorkflowNode): Set<string> {
  const s = new Set<string>();
  collectDeps(node.params, s);
  return s;
}

/**
 * 校验 spec：id 唯一、引用可达、无环、result 存在、每类型必填齐。抛错含节点 id。
 * 返回拓扑执行顺序（节点 id 列表）。
 */
export function validateWorkflow(spec: WorkflowSpec): string[] {
  if (!spec.nodes?.length) throw new Error("workflow：nodes 为空");
  const byId = new Map<string, WorkflowNode>();
  for (const n of spec.nodes) {
    if (!n.id) throw new Error("workflow：存在无 id 的节点");
    if (byId.has(n.id)) throw new Error(`workflow：节点 id 重复：${n.id}`);
    byId.set(n.id, n);
  }

  // 每类型必填
  for (const n of spec.nodes) {
    const p = n.params ?? {};
    switch (n.type) {
      case "gen_image":
        if (!p.prompt) throw new Error(`节点 ${n.id}(gen_image)：缺 prompt`);
        break;
      case "tts":
        if (!p.text) throw new Error(`节点 ${n.id}(tts)：缺 text`);
        break;
      case "gen_video":
        if (!p.prompt) throw new Error(`节点 ${n.id}(gen_video)：缺 prompt`);
        if (p.duration_from && !refNodeId(p.duration_from))
          throw new Error(`节点 ${n.id}(gen_video)：duration_from 必须是 $node 引用`);
        break;
      case "trim_audio":
        if (!p.audio) throw new Error(`节点 ${n.id}(trim_audio)：缺 audio（要分段的源音频引用）`);
        break;
      case "concat":
        if (!p.videos || p.videos.length < 2)
          throw new Error(`节点 ${n.id}(concat)：videos 至少 2 段`);
        break;
      case "assemble":
        if (!p.shots || p.shots.length < 1)
          throw new Error(`节点 ${n.id}(assemble)：shots 至少 1 拍`);
        break;
      default:
        throw new Error(`节点 ${n.id}：未知类型 ${(n as WorkflowNode).type}`);
    }
  }

  // 引用可达
  for (const n of spec.nodes) {
    for (const dep of depsOf(n)) {
      if (!byId.has(dep)) throw new Error(`节点 ${n.id}：引用不存在的节点 $${dep}`);
    }
  }
  // result 可省：省略时自动取唯一「终节点」（其 id 不被任何节点依赖的 sink）；多个候选才要求显式指定
  let resultRef = spec.result;
  if (!resultRef) {
    const referenced = new Set<string>();
    for (const n of spec.nodes) for (const dep of depsOf(n)) referenced.add(dep);
    const sinks = spec.nodes.filter((n) => !referenced.has(n.id)).map((n) => n.id);
    if (sinks.length === 1) {
      resultRef = `$${sinks[0]}`;
      spec.result = resultRef; // 回填，供 executeWorkflow 末端取产物
    } else {
      throw new Error(
        `workflow：缺 result 且无法自动判定终节点（候选：${sinks.join(", ") || "无"}），请显式指定 result 指向成片节点`,
      );
    }
  }
  const resultId = resultRef.replace(/^\$/, "");
  if (!byId.has(resultId)) throw new Error(`workflow：result 指向不存在的节点 ${resultRef}`);

  // 拓扑排序（Kahn），顺带查环
  const indeg = new Map<string, number>();
  const adj = new Map<string, string[]>(); // dep -> [dependents]
  for (const n of spec.nodes) indeg.set(n.id, 0);
  for (const n of spec.nodes) {
    for (const dep of depsOf(n)) {
      adj.set(dep, [...(adj.get(dep) ?? []), n.id]);
      indeg.set(n.id, (indeg.get(n.id) ?? 0) + 1);
    }
  }
  const queue = [...indeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift() as string;
    order.push(id);
    for (const nxt of adj.get(id) ?? []) {
      indeg.set(nxt, (indeg.get(nxt) ?? 0) - 1);
      if (indeg.get(nxt) === 0) queue.push(nxt);
    }
  }
  if (order.length !== spec.nodes.length)
    throw new Error("workflow：依赖成环（无法拓扑排序）");
  return order;
}

/** executeWorkflow 结果：成片文件名 + 逐节点产物地址（供下轮局部重生时 pin 复用未改动节点）。 */
export interface WorkflowResult {
  fileName: string;
  /** nodeId → /media 地址，含本轮跑出的与 reuse 复用的所有节点 */
  nodeOutputs: Record<string, string>;
}

/** 服务端跑完整条工作流，返回 result 节点产物 + 逐节点产物地址。 */
export async function executeWorkflow(
  spec: WorkflowSpec,
  ctx: EngineCtx,
  opts: {
    mediaDir: string;
    signal?: AbortSignal;
    onInit?: (init: EngineInit) => void;
    onProgress?: (p: EngineProgress) => void;
    /** 局部重生：nodeId → 上一轮该节点的 /media 产物；预置进 outputs 后跳过其重跑，只跑未 pin 的节点。 */
    reuse?: Record<string, string>;
  },
): Promise<WorkflowResult> {
  const order = validateWorkflow(spec);
  const { mediaDir, signal } = opts;
  const W = spec.output?.width ?? 720;
  const H = spec.output?.height ?? 1280;
  const FPS = spec.output?.fps ?? 30;
  const byId = new Map(spec.nodes.map((n) => [n.id, n]));
  const outputs = new Map<string, NodeOutput>();

  // pin 复用：把上一轮已生成、本轮未改动的节点产物预置进 outputs，run 循环里直接跳过它们。
  // 只需其产物文件仍在 mediaDir；kind 按扩展名推断，音/视频 probe 时长（供下游 duration_from）。
  if (opts.reuse) {
    for (const [nodeId, ref] of Object.entries(opts.reuse)) {
      if (!byId.has(nodeId)) throw new Error(`reuse 的节点「${nodeId}」不在本 workflow 里`);
      const name = basename(String(ref).replace(/^\/+/, ""));
      const filePath = join(mediaDir, name);
      if (!existsSync(filePath)) throw new Error(`reuse 节点「${nodeId}」的产物取不到：${ref}（文件不在，需重跑该节点）`);
      const kind = kindFromExt(name);
      const durationSec = kind === "image" ? undefined : (await probeDuration(filePath)) || undefined;
      outputs.set(nodeId, { fileName: name, filePath, kind, durationSec });
    }
  }

  /** 参考图/首帧/驱动音频引用 → data URI / https（provider 可吃）。$node→读本地成 data URI。 */
  const toProviderRef = (ref: string | undefined): string | undefined => {
    if (!ref) return undefined;
    if (ref.startsWith("@")) return ref === "@product" ? ctx.productImageDataUrl : undefined;
    const id = refNodeId(ref);
    if (id) {
      const dep = outputs.get(id);
      if (!dep) throw new Error(`引用不存在：${ref}`);
      return resolveMediaRef(dep.fileName, mediaDir);
    }
    return resolveMediaRef(ref, mediaDir); // /media→dataURI；https/data→原样
  };

  /** 拼接类输入引用 → 本地绝对路径。$node→其产物；/media→basename 归一到 mediaDir；https→SSRF 下载。 */
  const toLocalPath = async (ref: string | undefined): Promise<string | undefined> => {
    if (!ref) return undefined;
    const id = refNodeId(ref);
    if (id) {
      const dep = outputs.get(id);
      if (!dep) throw new Error(`引用不存在：${ref}`);
      return dep.filePath;
    }
    if (ref.startsWith("@")) throw new Error(`${ref} 不能作视频/音频拼接输入`);
    if (ref.startsWith("skill:")) {
      // 技能自带素材（如 workflow 剧本默认 BGM）→ 直接用其绝对路径（ffmpeg 可读，无需进 mediaDir）
      const p = resolveSkillAsset(ref, ctx.tenantId);
      if (!p) throw new Error(`技能自带素材取不到：${ref}`);
      return p;
    }
    if (/^https?:\/\//i.test(ref)) {
      const r = await downloadToMedia(ref, { signal, mediaDir });
      return r.filePath;
    }
    const name = basename(ref.replace(/^\/+/, "")); // 归一到 mediaDir，挡越界
    const p = join(mediaDir, name);
    if (!existsSync(p)) throw new Error(`文件取不到：${ref}`);
    return p;
  };

  // 骨架（含依赖 + 入参）一次性发出：前端可预铺全部节点为「待执行」、据 deps 画依赖图、预览每拍 prompt/输入
  opts.onInit?.({
    nodes: spec.nodes.map((n) => ({ id: n.id, type: n.type, deps: [...depsOf(n)], input: n.params })),
  });

  const total = order.length;
  const done: string[] = []; // 已完成节点 /media 地址（失败时回报，不丢产物）
  for (const nodeId of order) {
    const node = byId.get(nodeId) as WorkflowNode;
    const emit = (status: EngineProgress["status"], message: string, out?: NodeOutput) =>
      opts.onProgress?.({
        completed: done.length,
        total,
        nodeId,
        nodeType: node.type,
        status,
        message,
        outputUrl: out ? `/media/${out.fileName}` : undefined,
        outputKind: out?.kind,
      });

    // pin 复用的节点：产物已预置，直接标记完成、跳过重跑。
    const pinned = outputs.get(nodeId);
    if (pinned) {
      done.push(`/media/${pinned.fileName}`);
      emit("done", localize(`♻ Reusing the previous output`, `♻ 复用上次产物`), pinned);
      continue;
    }

    emit("running", localize(`Running ${node.type}…`, `${node.type} 生成中…`));
    // 生图/生视频节点：记录入参+结果，供后续模型优化（node.params 是原始短引用，无 base64）
    const isGen = node.type === "gen_image" || node.type === "gen_video";
    const genKind = node.type === "gen_video" ? "video" : "image";
    const genProvider = node.type === "gen_video" ? ctx.videoBackend || "default" : undefined;
    const t0 = Date.now();
    try {
      const out = await runNode(node, {
        ctx,
        mediaDir,
        signal,
        W,
        H,
        FPS,
        outputs,
        toProviderRef,
        toLocalPath,
        onProviderProgress: (m) => emit("running", m),
      });
      outputs.set(nodeId, out);
      done.push(`/media/${out.fileName}`);
      if (isGen)
        logGeneration(mediaDir, {
          kind: genKind,
          source: "workflow",
          node: nodeId,
          provider: genProvider,
          prompt: typeof node.params?.prompt === "string" ? node.params.prompt : undefined,
          inputs: node.params as Record<string, unknown>,
          result: { fileName: out.fileName },
          ms: Date.now() - t0,
        });
      emit("done", `✓ ${node.type}`, out);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isGen)
        logGeneration(mediaDir, {
          kind: genKind,
          source: "workflow",
          node: nodeId,
          provider: genProvider,
          prompt: typeof node.params?.prompt === "string" ? node.params.prompt : undefined,
          inputs: node.params as Record<string, unknown>,
          error: msg,
          ms: Date.now() - t0,
        });
      emit("failed", `✗ ${node.type}：${msg}`);
      const partial = done.length ? localize(`. Completed outputs: ${done.join(", ")}`, `。已完成产物：${done.join("、")}`) : "";
      throw new Error(localize(`Node ${nodeId} (${node.type}) failed: ${msg}${partial}`, `节点 ${nodeId}(${node.type}) 失败：${msg}${partial}`));
    }
  }

  // validateWorkflow 已保证 spec.result 有值（省略时已回填为唯一终节点）
  const resultId = (spec.result ?? "").replace(/^\$/, "");
  const result = outputs.get(resultId);
  if (!result) throw new Error(`workflow：result 节点 ${spec.result} 无产物`);
  // 逐节点产物一并回传：模型下轮只想改某节点时，把未改动节点用这些地址 pin 住即可局部重生。
  const nodeOutputs: Record<string, string> = {};
  for (const [id, out] of outputs) nodeOutputs[id] = `/media/${out.fileName}`;
  return { fileName: result.fileName, nodeOutputs };
}

interface RunCtx {
  ctx: EngineCtx;
  mediaDir: string;
  signal?: AbortSignal;
  W: number;
  H: number;
  FPS: number;
  outputs: Map<string, NodeOutput>;
  toProviderRef: (ref: string | undefined) => string | undefined;
  toLocalPath: (ref: string | undefined) => Promise<string | undefined>;
  onProviderProgress: (message: string) => void;
}

async function runNode(node: WorkflowNode, rc: RunCtx): Promise<NodeOutput> {
  const p = node.params ?? {};
  const { mediaDir, signal } = rc;
  const onProgress = (info: { message?: string }) => {
    if (info.message) rc.onProviderProgress(info.message);
  };

  if (node.type === "gen_image") {
    const provider = createImageProvider();
    const referenceImageUrl = rc.toProviderRef(p.reference);
    const r = await provider.generate({ prompt: p.prompt as string, referenceImageUrl, seed: p.seed, mediaDir, signal, onProgress });
    return { fileName: r.fileName, filePath: join(mediaDir, r.fileName), kind: "image" };
  }

  if (node.type === "tts") {
    const provider = createAudioProvider();
    const r = await provider.generate({ text: p.text as string, gender: p.gender, voiceId: p.voice_id, seed: p.seed, mediaDir, signal, onProgress });
    const filePath = join(mediaDir, r.fileName);
    const durationSec = (await probeDuration(filePath)) || undefined;
    return { fileName: r.fileName, filePath, kind: "audio", durationSec };
  }

  if (node.type === "gen_video") {
    const provider = createVideoProvider(rc.ctx.videoBackend);
    const firstFrameUrl = provider.supportsFirstFrame
      ? rc.toProviderRef(p.first_frame) ?? rc.ctx.productImageDataUrl
      : undefined;
    const audioUrl = rc.toProviderRef(p.audio);
    // 逐拍 TTS 定时长：取引用 tts 节点的实测时长，向上取整并 clamp 到 [min,15]
    // 最短时长按后端定：tianmu-video 支持到 2s（卡点短拍用），其余后端仍按 4s 起。
    const minDur = provider.name === "tianmu-video" ? 2 : 4;
    let durationSec = p.duration;
    const durId = refNodeId(p.duration_from);
    if (durId) {
      const dep = rc.outputs.get(durId);
      if (!dep?.durationSec) throw new Error(`duration_from 引用无时长：${p.duration_from}`);
      durationSec = dep.durationSec;
    }
    if (durationSec != null) durationSec = Math.min(15, Math.max(minDur, Math.ceil(durationSec)));
    const r = await provider.generate({
      prompt: p.prompt as string,
      durationSec,
      ratio: p.ratio ?? "9:16",
      seed: p.seed,
      firstFrameUrl,
      audioUrl,
      generateAudio: p.generate_audio,
      mediaDir,
      signal,
      onProgress,
    });
    const filePath = join(mediaDir, r.fileName);
    return { fileName: r.fileName, filePath, kind: "video", durationSec: (await probeDuration(filePath)) || undefined };
  }

  if (node.type === "trim_audio") {
    // 把整条 BGM/音频切一段，产出纯 wav；供 gen_video 的 audio 分段驱动、或 assemble 的 voice/bgm
    const src = await rc.toLocalPath(p.audio);
    if (!src) throw new Error(`trim_audio：audio 取不到：${p.audio}`);
    const fileName = await trimAudio({ audioPath: src, start: p.start, end: p.end, duration: p.duration, mediaDir });
    const filePath = join(mediaDir, fileName);
    return { fileName, filePath, kind: "audio", durationSec: (await probeDuration(filePath)) || undefined };
  }

  if (node.type === "concat") {
    const videoPaths: string[] = [];
    for (const [idx, v] of (p.videos ?? []).entries()) {
      const lp = await rc.toLocalPath(v);
      if (!lp) throw new Error(`concat 第 ${idx + 1} 段取不到：${v}`);
      videoPaths.push(lp);
    }
    const fileName = await concatVideos({ videoPaths, width: rc.W, height: rc.H, fps: rc.FPS, mediaDir });
    const filePath = join(mediaDir, fileName);
    return { fileName, filePath, kind: "video", durationSec: (await probeDuration(filePath)) || undefined };
  }

  // assemble
  const shots: AssembleShot[] = [];
  for (const [idx, s] of (p.shots ?? []).entries()) {
    const videoPath = await rc.toLocalPath(s.video);
    if (!videoPath) throw new Error(`assemble 第 ${idx + 1} 拍视频取不到：${s.video}`);
    const voicePath = await rc.toLocalPath(s.voice);
    shots.push({ videoPath, voicePath });
  }
  const bgmPath = await rc.toLocalPath(p.bgm);
  const fileName = await assembleVideo({
    shots,
    bgmPath,
    bgmVolume: p.bgm_volume,
    width: rc.W,
    height: rc.H,
    fps: rc.FPS,
    mediaDir,
  });
  const filePath = join(mediaDir, fileName);
  return { fileName, filePath, kind: "video", durationSec: (await probeDuration(filePath)) || undefined };
}
