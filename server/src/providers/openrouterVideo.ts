import { localize } from "../language.js";
/**
 * OpenRouter 视频 provider（异步 /api/v1/videos）。
 * 可参数化 model：默认 Seedance-2.0-fast；happyhorse 用 alibaba/happyhorse-1.1。
 * 支持首帧（frame_images.first_frame）。用 OPENROUTER_API_KEY。
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { downloadTo, pollVideo, submitVideo } from "../openrouter.js";
import { env } from "./http.js";
import type { GenResult, VideoGenOptions, VideoProvider } from "./types.js";

export interface OpenRouterVideoConfig {
  /** 展示用名字（如 openrouter / happyhorse） */
  name?: string;
  /** OpenRouter 视频模型 id */
  model?: string;
  /** 是否让模型生成音频（模型不支持时应为 false） */
  generateAudio?: boolean;
  /** 默认分辨率 */
  defaultResolution?: string;
}

export class OpenRouterVideoProvider implements VideoProvider {
  readonly name: string;
  readonly supportsFirstFrame = true;
  private readonly model: string;
  private readonly generateAudio: boolean;
  private readonly defaultResolution: string;

  constructor(cfg: OpenRouterVideoConfig = {}) {
    this.name = cfg.name ?? "openrouter";
    this.model = cfg.model ?? (env("VIDEO_MODEL") || "bytedance/seedance-2.0-fast");
    this.generateAudio = cfg.generateAudio ?? true;
    this.defaultResolution = cfg.defaultResolution ?? "720p";
  }

  async generate(opts: VideoGenOptions): Promise<GenResult> {
    const job = await submitVideo({
      model: this.model,
      prompt: opts.prompt,
      duration: opts.durationSec ?? 5,
      resolution: opts.resolution ?? this.defaultResolution,
      aspect_ratio: opts.ratio ?? "9:16",
      generate_audio: this.generateAudio,
      seed: opts.seed,
      first_frame_url: opts.firstFrameUrl,
    });
    opts.onProgress?.({ status: "generating", percent: 0, message: localize("Job submitted. Generating video…", "任务已提交，生成中…") });

    const done = await pollVideo(job, {
      signal: opts.signal,
      onProgress: ({ status, percent }) =>
        opts.onProgress?.({
          status: "generating",
          percent,
          message: localize(`Generating… ${percent != null ? percent + "%" : status}`, `生成中… ${percent != null ? percent + "%" : status}`),
        }),
    });
    opts.onProgress?.({ status: "downloading", percent: 100, message: localize("Downloading video…", "下载视频…") });

    const fileName = `${randomUUID()}.mp4`;
    await downloadTo(done.videoUrl!, join(opts.mediaDir, fileName));
    return { fileName, sourceUrl: done.videoUrl, meta: { jobId: done.id, model: this.model } };
  }
}
