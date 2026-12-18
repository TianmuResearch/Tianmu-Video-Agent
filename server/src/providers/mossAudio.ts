import { localize } from "../language.js";
import { copySharedOutput } from "./sharedOutput.js";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ModelAPIError,
  deepFind,
  downloadToFile,
  env,
  postJson,
} from "./http.js";
import type { AudioGenOptions, AudioProvider, GenResult } from "./types.js";

const DEFAULT_BASE_URL = "";
const DEFAULT_PATH = "/generate_speech";

function cfg() {
  return {
    baseUrl: (env("TIANMU_TTS_URL") || DEFAULT_BASE_URL).replace(/\/$/, ""),
    path: env("TIANMU_TTS_PATH") || DEFAULT_PATH,
    timeout: Number(env("TIANMU_TTS_TIMEOUT_SECONDS", "300")) * 1000,
  };
}

export class MossAudioProvider implements AudioProvider {
  readonly name = "moss";

  async generate(opts: AudioGenOptions): Promise<GenResult> {
    const c = cfg();
    if (!c.baseUrl) throw new ModelAPIError("请设置 TIANMU_TTS_URL");
    if (!opts.text?.trim()) throw new ModelAPIError("Moss 合成文本为空");
    opts.onProgress?.({ status: "generating", message: localize("Generating speech…", "语音合成中…") });

    const payload: Record<string, unknown> = {
      text: opts.text.trim(),
      voice_id: opts.voiceId,
      gender: opts.gender || "female",
      duration_sec: opts.durationSec ?? 10.0,
      silence_sec: 0.0,
      tokens_per_second: 12.5,
      seed: opts.seed ?? 42,
      audio_temperature: 1.7,
      audio_top_p: 0.8,
      audio_top_k: 25,
      audio_repetition_penalty: 1.0,
      return_base64: true,
    };

    const { status, json, text } = await postJson(`${c.baseUrl}${c.path}`, payload, {
      timeoutMs: c.timeout,
    });
    if (status !== 200) {
      throw new ModelAPIError(`Moss 合成失败 HTTP ${status}: ${text.slice(0, 300)}`, status, text);
    }
    if (json && typeof json === "object" && (json as { success?: unknown }).success === false) {
      const msg = deepFind(json, ["message", "msg", "error", "error_message"]);
      throw new ModelAPIError(`Moss 合成失败：${msg ?? text.slice(0, 300)}`, status, text);
    }

    const fileName = `${randomUUID()}.wav`;
    const filePath = join(opts.mediaDir, fileName);

    // 时间戳/时长（参照 moss.py 返回：duration_sec + word_timestamps/timestamps/alignment）
    const durationSec = deepFind(json, ["duration_sec", "duration"]);
    const timestamps = deepFind(json, ["word_timestamps", "timestamps", "alignment", "segments"]);
    const meta = {
      provider: "moss",
      durationSec: typeof durationSec === "number" ? durationSec : undefined,
      timestamps: timestamps ?? undefined,
    };

    // 1) base64 音频
    const b64 = deepFind(json, ["audio_base64", "base64", "wav_base64", "audio"]);
    if (typeof b64 === "string" && b64.length > 100) {
      const raw = b64.startsWith("data:") ? b64.slice(b64.indexOf(",") + 1) : b64;
      await writeFile(filePath, Buffer.from(raw, "base64"));
      return { fileName, meta };
    }
    // 2) 可下载 url
    const url = deepFind(json, ["audio_url", "url", "download_url"]);
    if (typeof url === "string" && /^https?:\/\//i.test(url)) {
      await downloadToFile(url, filePath, { timeoutMs: c.timeout });
      return { fileName, sourceUrl: url, meta };
    }
    if (await copySharedOutput(deepFind(json, ["audio_path", "output_path", "path"]), filePath)) {
      return { fileName, meta: { ...meta, sharedPath: true } };
    }
    throw new ModelAPIError("语音服务需返回音频数据或可下载 URL");
  }
}
