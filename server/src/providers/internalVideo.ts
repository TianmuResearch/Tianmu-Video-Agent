import { localize, inEnglish } from "../language.js";
import { copySharedOutput } from "./sharedOutput.js";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ModelAPIError, deepFind, downloadToFile, env, postJson } from "./http.js";
import type { GenResult, VideoGenOptions, VideoProvider } from "./types.js";

const DEFAULT_BASE_URL = "";
const DEFAULT_PATH = "/generate_video";

function dimensions(ratio?: string): { width: number; height: number } {
  const [a, b] = (ratio || "9:16").split(":").map(Number);
  if (a > b) return { width: 1344, height: 768 };
  if (a === b) return { width: 1024, height: 1024 };
  return { width: 768, height: 1344 };
}

/**
 * 把一个素材引用（data URI 或 http(s) URL）拆成服务字段。
 * kind 决定字段前缀：image_* / audio_*；也用于 reference_images[i]（kind 恒为 image）。
 */
function mediaFields(kind: "image" | "audio", value?: string): Record<string, string> {
  if (!value) return {};
  if (value.startsWith("data:")) {
    const comma = value.indexOf(",");
    const semi = value.indexOf(";");
    const mime = comma > 5 ? value.slice(5, semi > 0 ? semi : comma) : "";
    const ext = mime.split("/")[1] || (kind === "image" ? "png" : "wav");
    return { [`${kind}_base64`]: value.slice(comma + 1), [`${kind}_filename`]: `${kind}.${ext}` };
  }
  if (/^https?:\/\//i.test(value)) return { [`${kind}_url`]: value };
  return {};
}

/** ffmpeg 从任意容器抽出音轨转 wav（pcm 16bit/44.1k/立体声）。失败返回 null。 */
async function extractAudioWav(srcBuf: Buffer, mediaDir: string): Promise<Buffer | null> {
  const tmpIn = join(mediaDir, `._a2v_${randomUUID()}`);
  const tmpOut = join(mediaDir, `._a2v_${randomUUID()}.wav`);
  try {
    await writeFile(tmpIn, srcBuf);
    const ok = await new Promise<boolean>((res) => {
      const p = spawn("ffmpeg", [
        "-v", "error", "-i", tmpIn,
        "-vn", "-acodec", "pcm_s16le", "-ar", "44100", "-ac", "2", "-y", tmpOut,
      ]);
      p.on("error", () => res(false));
      p.on("close", (code) => res(code === 0));
    });
    return ok ? await readFile(tmpOut) : null;
  } catch {
    return null;
  } finally {
    await unlink(tmpIn).catch(() => {});
    await unlink(tmpOut).catch(() => {});
  }
}

/**
 * 驱动音频字段：务必用**纯音频**送出。
 * 若引用是视频容器（mp4/webm/mov…，data:video/* 或裸 base64）→ 先 ffmpeg 抽音轨转 wav 再发，
 * 否则 tianmu-video 会把视频当音频、口型驱动跑偏。https 直接给 audio_url（服务端自取）。
 */
async function audioFields(audioUrl: string | undefined, mediaDir: string): Promise<Record<string, string>> {
  if (!audioUrl) return {};
  if (/^https?:\/\//i.test(audioUrl)) return { audio_url: audioUrl };
  if (!audioUrl.startsWith("data:")) return {};
  const comma = audioUrl.indexOf(",");
  const semi = audioUrl.indexOf(";");
  const mime = comma > 5 ? audioUrl.slice(5, semi > 0 ? semi : comma) : "";
  let b64 = audioUrl.slice(comma + 1);
  let ext = mime.split("/")[1] || "wav";
  if (!mime.startsWith("audio/")) {
    const wav = await extractAudioWav(Buffer.from(b64, "base64"), mediaDir);
    if (wav) {
      b64 = wav.toString("base64");
      ext = "wav";
    }
  }
  return { audio_base64: b64, audio_filename: `audio.${ext}` };
}

export class InternalVideoProvider implements VideoProvider {
  readonly name = "tianmu-video";
  readonly supportsFirstFrame = true;

  async generate(opts: VideoGenOptions): Promise<GenResult> {
    const baseUrl = (env("TIANMU_MEDIA_GEN_URL") || DEFAULT_BASE_URL).replace(/\/$/, "");
    if (!baseUrl) throw new ModelAPIError(localize("Set TIANMU_MEDIA_GEN_URL to your video service URL.", "请设置 TIANMU_MEDIA_GEN_URL"));
    const path = env("TIANMU_MEDIA_GEN_PATH") || DEFAULT_PATH;
    const timeoutSec = Number(env("TIANMU_MEDIA_GEN_TIMEOUT_SECONDS", "1800"));
    const model = env("TIANMU_MEDIA_GEN_MODEL");
    const { width, height } = dimensions(opts.ratio);
    const fps = Number(env("TIANMU_MEDIA_GEN_FPS", "24"));

    // 多参考帧：每个元素带 frame_index + image_*（三选一），字段结构同顶层 image。
    const referenceImages = (opts.referenceFrames ?? [])
      .map((f) => ({ frame_index: f.frameIndex, ...mediaFields("image", f.url) }))
      .filter((r) => "image_base64" in r || "image_url" in r);

    const payload: Record<string, unknown> = {
      prompt: opts.prompt,
      width,
      height,
      fps,
      seed: opts.seed ?? 42,
      max_retry: Number(env("TIANMU_MEDIA_GEN_MAX_RETRY", "1")),
      return_base64: true,
      // 不设就整个不传：传空串等于「显式选了个空模型」，服务端未必回落到默认
      ...(model ? { model } : {}),
      ...mediaFields("image", opts.firstFrameUrl),
      ...(await audioFields(opts.audioUrl, opts.mediaDir)),
      ...(referenceImages.length ? { reference_images: referenceImages } : {}),
    };
    /** 音驱时长由音频决定；纯图生视频使用符合 8k+1 约束的帧数。 */
    if (!opts.audioUrl) {
      const numFrames = Math.max(9, Math.round(((opts.durationSec ?? 5) * fps) / 8) * 8 + 1);
      payload.num_frames = numFrames;
    }

    opts.onProgress?.({
      status: "submitting",
      message: inEnglish() ? `Submitting the TianMu video job${model ? " (" + model + ")" : ""}…` : `提交天目视频任务（tianmu-video${model ? `/${model}` : ""}${opts.audioUrl ? "，音驱" : ""}${
        referenceImages.length ? `，${referenceImages.length}参考帧` : ""
      }）…`,
    });
    const { status, json, text } = await postJson(`${baseUrl}${path}`, payload, {
      timeoutMs: timeoutSec * 1000,
    });
    if (status !== 200) {
      throw new ModelAPIError(localize(`TianMu video generation failed with HTTP ${status}: ${text.slice(0, 500)}`, `天目视频生成失败 HTTP ${status}: ${text.slice(0, 500)}`), status, text);
    }
    if (json && typeof json === "object" && (json as { success?: unknown }).success === false) {
      const msg = deepFind(json, ["message", "msg", "error", "error_message"]);
      throw new ModelAPIError(localize(`TianMu video generation failed: ${msg ?? text.slice(0, 300)}`, `天目视频生成失败：${msg ?? text.slice(0, 300)}`), status, text);
    }

    opts.onProgress?.({ status: "downloading", percent: 100, message: localize("Saving the generated video…", "保存生成视频…") });
    const fileName = `${randomUUID()}.mp4`;
    const filePath = join(opts.mediaDir, fileName);
    const meta: Record<string, unknown> = {
      provider: this.name,
      ...(model ? { model } : {}),
      width,
      height,
      fps,
      seed: deepFind(json, ["seed"]) ?? opts.seed ?? 42,
      numFrames: deepFind(json, ["num_frames"]),
      videoDurationSec: deepFind(json, ["video_duration_sec"]),
      audioDurationSec: deepFind(json, ["audio_duration_sec"]),
      lastFrameUrl: deepFind(json, ["last_frame_url"]),
    };

    // 1) base64（return_base64 打开时才有）
    const b64 = deepFind(json, ["video_base64", "mp4_base64", "base64"]);
    if (typeof b64 === "string" && b64.length > 100) {
      const raw = b64.startsWith("data:") ? b64.slice(b64.indexOf(",") + 1) : b64;
      await writeFile(filePath, Buffer.from(raw, "base64"));
      return { fileName, meta };
    }
    // 2) 公网 URL 下载
    const url = deepFind(json, ["video_url", "download_url", "url"]);
    let downloadError: unknown;
    if (typeof url === "string" && /^https?:\/\//i.test(url)) {
      try {
        await downloadToFile(url, filePath, { timeoutMs: timeoutSec * 1000 });
        return { fileName, sourceUrl: url, meta };
      } catch (error) {
        downloadError = error; // 下载失败时尝试已配置的共享目录
      }
    }
    if (await copySharedOutput(deepFind(json, ["video_path", "output_path", "path"]), filePath)) {
      return { fileName, meta: { ...meta, sharedPath: true } };
    }
    throw new ModelAPIError(downloadError ? localize("Video download failed", "视频下载失败") : localize("The service must return video_base64 or video_url", "服务需返回 video_base64 或 video_url"));
  }
}
