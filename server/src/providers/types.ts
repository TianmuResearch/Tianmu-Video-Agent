export type AssetKind = "image" | "audio" | "video";

export interface ProgressInfo {
  status: string;
  percent?: number;
  message?: string;
}

export type OnProgress = (info: ProgressInfo) => void;

export interface GenContext {
  /** 落地目录（绝对路径） */
  mediaDir: string;
  signal?: AbortSignal;
  onProgress?: OnProgress;
}

export interface VideoGenOptions extends GenContext {
  prompt: string;
  durationSec?: number;
  resolution?: string;
  ratio?: string;
  seed?: number;
  /** 首帧参考图（data URI 或 https）。provider 不支持则忽略。 */
  firstFrameUrl?: string;
  /** 驱动音频（data URI 或 https）。仅音驱视频后端使用。 */
  audioUrl?: string;
  /** 多参考帧：指定帧位置绑定一张参考图（data URI 或 https）。仅支持的后端（tianmu-video）使用。 */
  referenceFrames?: { frameIndex: number; url: string }[];
  /** 是否让模型自带音频（支持的后端如 LTX/openrouter）。compose 分镜可设 false 出静音片。 */
  generateAudio?: boolean;
}

export interface ImageGenOptions extends GenContext {
  prompt: string;
  size?: string;
  seed?: number;
  /** 参考图（图生图/编辑），data URI 或 https */
  referenceImageUrl?: string;
}

export interface AudioGenOptions extends GenContext {
  /** 口播/台词文本 */
  text: string;
  voiceId?: string;
  gender?: string;
  durationSec?: number;
  seed?: number;
}

export interface GenResult {
  /** 保存到 mediaDir 的文件名（不含目录） */
  fileName: string;
  sourceUrl?: string;
  meta?: Record<string, unknown>;
}

export interface VideoProvider {
  readonly name: string;
  readonly supportsFirstFrame: boolean;
  generate(opts: VideoGenOptions): Promise<GenResult>;
}

export interface ImageProvider {
  readonly name: string;
  generate(opts: ImageGenOptions): Promise<GenResult>;
}

export interface AudioProvider {
  readonly name: string;
  generate(opts: AudioGenOptions): Promise<GenResult>;
}
