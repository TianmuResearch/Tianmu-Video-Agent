import { localize } from "../language.js";
/**
 * Moss 开放平台 TTS（platform.mosi.cn / api.mosi.cn）。
 * POST /v1/audio/speech，Bearer 鉴权，delivery_method=url 返回结果 URL，下载到 media。
 * 公网可用，需 MOSS_PLATFORM_API_KEY + voice_id。
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ModelAPIError, downloadToFile, env, postJson } from "./http.js";
import type { AudioGenOptions, AudioProvider, GenResult } from "./types.js";

const DEFAULT_BASE_URL = "https://api.mosi.cn/v1";
const DEFAULT_MODEL = "moss-tts";

function cfg() {
  return {
    baseUrl: (env("MOSS_PLATFORM_BASE_URL") || DEFAULT_BASE_URL).replace(/\/$/, ""),
    apiKey: env("MOSS_PLATFORM_API_KEY"),
    model: env("MOSS_PLATFORM_MODEL") || DEFAULT_MODEL,
    voiceId: env("MOSS_PLATFORM_VOICE_ID"),
    format: env("MOSS_PLATFORM_FORMAT") || "mp3",
    timeout: Number(env("MOSS_PLATFORM_TIMEOUT_SEC", "120")) * 1000,
  };
}

export class MossPlatformAudioProvider implements AudioProvider {
  readonly name = "moss-platform";

  async generate(opts: AudioGenOptions): Promise<GenResult> {
    const c = cfg();
    if (!opts.voiceId && !c.voiceId) throw new ModelAPIError("请设置 MOSS_PLATFORM_VOICE_ID");
    if (!c.apiKey) throw new ModelAPIError("Moss 平台需要 MOSS_PLATFORM_API_KEY");
    if (!opts.text?.trim()) throw new ModelAPIError("合成文本为空");
    opts.onProgress?.({ status: "generating", message: localize("Generating speech…", "语音合成中…") });

    const { status, json, text } = await postJson(
      `${c.baseUrl}/audio/speech`,
      {
        model: c.model,
        input: opts.text.trim(),
        voice_id: opts.voiceId || c.voiceId,
        response_format: c.format,
        delivery_method: "url",
      },
      { headers: { Authorization: `Bearer ${c.apiKey}` }, timeoutMs: c.timeout },
    );
    if (status !== 200) {
      throw new ModelAPIError(
        `Moss 平台合成失败 HTTP ${status}: ${json?.error?.message ?? text.slice(0, 300)}`,
        status,
        text,
      );
    }
    const url = json?.url;
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
      throw new ModelAPIError("Moss 平台未返回音频 URL", status, text);
    }

    const ext = (json?.response_format || c.format || "mp3").toLowerCase();
    const fileName = `${randomUUID()}.${ext === "wav" ? "wav" : "mp3"}`;
    await downloadToFile(url, join(opts.mediaDir, fileName), { timeoutMs: c.timeout });
    return { fileName, sourceUrl: url, meta: { provider: "moss-platform", voiceId: opts.voiceId || c.voiceId } };
  }
}
