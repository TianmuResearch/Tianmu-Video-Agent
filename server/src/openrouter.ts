/**
 * OpenRouter 视频生成客户端（bytedance/seedance-2.0-fast）
 *
 * 异步流程：
 *   1. POST /api/v1/videos            -> 202，返回 { id, polling_url, status }
 *   2. 轮询 polling_url 或 /videos/{id} -> status 变为 completed / failed
 *   3. 从 completed 响应的 unsigned_urls[0] 下载 mp4
 *
 * OpenRouter 视频接口仍在演进，字段以实际返回为准，这里做防御式解析。
 */
import { writeFile } from "node:fs/promises";
import { env } from "./providers/http.js";

const BASE = "https://openrouter.ai/api/v1";

/** 轮询总超时（秒），默认 960s=16min。慢模型（hailuo 等）可用环境变量再放宽。 */
function pollTimeoutMs(): number {
  const sec = Number(env("TIANMU_OPENROUTER_POLL_TIMEOUT_SEC", "960"));
  return (Number.isFinite(sec) && sec > 0 ? sec : 960) * 1000;
}

export interface SubmitVideoParams {
  model: string;
  prompt: string;
  duration?: number;
  resolution?: string;
  aspect_ratio?: string;
  generate_audio?: boolean;
  seed?: number;
  /** 首帧参考图（图生视频·精确首帧控制），可为 https URL 或 data URI。带货商品图用这个。 */
  first_frame_url?: string;
  /** 末帧参考图（可选） */
  last_frame_url?: string;
  /** 风格/内容参考图（非精确首帧），可选 */
  reference_image_url?: string;
}

export interface VideoJob {
  id: string;
  status: string;
  pollingUrl?: string;
  /** 完成后可用 */
  videoUrl?: string;
  raw: unknown;
}

export class OpenRouterError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "OpenRouterError";
  }
}

function apiKey(): string {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) {
    throw new OpenRouterError(
      "缺少 OPENROUTER_API_KEY，无法调用视频生成接口。请在 .env 中配置。",
    );
  }
  return key;
}

function headers(): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey()}`,
    "Content-Type": "application/json",
    "X-Title": "tianmu-aigc-agent",
  };
}

/** 从任意返回体里尽量抽取视频下载地址 */
function extractVideoUrl(body: any): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const candidates: unknown[] = [
    body.unsigned_urls?.[0],
    body.signed_urls?.[0],
    body.output?.[0]?.url,
    body.output?.url,
    body.result?.unsigned_urls?.[0],
    body.data?.[0]?.url,
    body.video?.url,
    body.url,
  ];
  return candidates.find((c): c is string => typeof c === "string" && c.length > 0);
}

function normalizeJob(body: any): VideoJob {
  const id = body?.id ?? body?.job_id ?? body?.jobId ?? "";
  const status = String(body?.status ?? body?.state ?? "unknown").toLowerCase();
  const pollingUrl = body?.polling_url ?? body?.pollingUrl ?? undefined;
  return { id, status, pollingUrl, videoUrl: extractVideoUrl(body), raw: body };
}

/** 提交一个视频生成任务 */
export async function submitVideo(params: SubmitVideoParams): Promise<VideoJob> {
  const body: Record<string, unknown> = {
    model: params.model,
    prompt: params.prompt,
    duration: params.duration,
    resolution: params.resolution,
    aspect_ratio: params.aspect_ratio,
    generate_audio: params.generate_audio ?? true,
    seed: params.seed,
  };

  // 首帧/末帧精确控制（frame_images 优先于 input_references）
  const frames: Array<Record<string, unknown>> = [];
  if (params.first_frame_url) {
    frames.push({
      type: "image_url",
      image_url: { url: params.first_frame_url },
      frame_type: "first_frame",
    });
  }
  if (params.last_frame_url) {
    frames.push({
      type: "image_url",
      image_url: { url: params.last_frame_url },
      frame_type: "last_frame",
    });
  }
  if (frames.length) body.frame_images = frames;

  if (params.reference_image_url) {
    body.input_references = [
      { type: "image_url", image_url: { url: params.reference_image_url } },
    ];
  }
  // 去掉 undefined，避免部分 provider 报错
  for (const k of Object.keys(body)) {
    if (body[k] === undefined) delete body[k];
  }

  const res = await fetch(`${BASE}/videos`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new OpenRouterError(
      `提交视频任务失败 (HTTP ${res.status}): ${
        (json as any)?.error?.message ?? JSON.stringify(json)
      }`,
      res.status,
      json,
    );
  }
  return normalizeJob(json);
}

/** 查询一次任务状态 */
export async function fetchJob(job: VideoJob): Promise<VideoJob> {
  const url = new URL(job.pollingUrl ?? `${BASE}/videos/${encodeURIComponent(job.id)}`, BASE);
  if (url.origin !== new URL(BASE).origin) throw new OpenRouterError("Invalid polling origin");
  const res = await fetch(url, { headers: headers() });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new OpenRouterError(
      `查询视频任务失败 (HTTP ${res.status}): ${JSON.stringify(json)}`,
      res.status,
      json,
    );
  }
  const next = normalizeJob(json);
  // 保留原 id / pollingUrl，避免轮询响应里缺字段
  return { ...job, ...next, id: next.id || job.id, pollingUrl: next.pollingUrl ?? job.pollingUrl };
}

const TERMINAL_OK = new Set(["completed", "succeeded", "success", "done"]);
const TERMINAL_FAIL = new Set(["failed", "error", "canceled", "cancelled"]);

export interface PollOptions {
  signal?: AbortSignal;
  intervalMs?: number;
  timeoutMs?: number;
  onProgress?: (info: { status: string; percent?: number }) => void;
}

/** 轮询直到完成，返回带 videoUrl 的 job */
export async function pollVideo(
  job: VideoJob,
  opts: PollOptions = {},
): Promise<VideoJob> {
  const interval = opts.intervalMs ?? 5000;
  const timeout = opts.timeoutMs ?? pollTimeoutMs();
  const start = Date.now();

  let current = job;
  // 提交即完成（部分同步 provider）
  if (TERMINAL_OK.has(current.status) && current.videoUrl) return current;

  while (true) {
    if (opts.signal?.aborted) throw new OpenRouterError("视频生成已取消");
    if (Date.now() - start > timeout) {
      throw new OpenRouterError(`视频生成超时（> ${Math.round(timeout / 1000)}s）`);
    }

    await sleep(interval, opts.signal);
    current = await fetchJob(current);

    const percent =
      typeof (current.raw as any)?.progress === "number"
        ? Math.round((current.raw as any).progress * (((current.raw as any).progress <= 1) ? 100 : 1))
        : undefined;
    opts.onProgress?.({ status: current.status, percent });

    if (TERMINAL_OK.has(current.status)) {
      if (!current.videoUrl) current = await fetchJob(current); // 再取一次拿 url
      if (!current.videoUrl) {
        throw new OpenRouterError("任务已完成但未返回视频地址", undefined, current.raw);
      }
      return current;
    }
    if (TERMINAL_FAIL.has(current.status)) {
      const msg =
        (current.raw as any)?.error?.message ??
        (current.raw as any)?.error ??
        "未知错误";
      throw new OpenRouterError(`视频生成失败: ${msg}`, undefined, current.raw);
    }
  }
}

/** 下载视频到本地文件 */
export async function downloadTo(url: string, filePath: string): Promise<void> {
  // OpenRouter 的 /videos/{id}/content 下载地址需要带 Bearer 鉴权；
  // 预签名(unsigned)地址则不需要。按 host 判断是否附带 key。
  const headers: Record<string, string> = {};
  try {
    if (new URL(url).origin === new URL(BASE).origin) {
      headers.Authorization = `Bearer ${apiKey()}`;
    }
  } catch {
    /* 非法 URL 交给 fetch 报错 */
  }

  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new OpenRouterError(`下载视频失败 (HTTP ${res.status})`, res.status);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await writeFile(filePath, buf);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new OpenRouterError("已取消"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new OpenRouterError("已取消"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
