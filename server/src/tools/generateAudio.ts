import { localize, inEnglish } from "../language.js";
/**
 * generate_audio —— 语音合成工具（默认 moss TTS）。
 * 把口播/台词文本合成为语音，返回可在网页播放的音频地址。
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createAudioProvider } from "../providers/index.js";
import { ModelAPIError } from "../providers/http.js";
import type { AssetDetails } from "./assetDetails.js";

export interface GenerateAudioConfig {
  mediaDir: string;
  mediaUrlPrefix?: string;
  provider?: string;
  /** 生成成功后回调，用于把音频（含时长/时间戳）记入会话，供音驱视频使用。 */
  onGenerated?: (info: { url: string; durationSec?: number; timestamps?: unknown }) => void;
}

export function createGenerateAudioTool(config: GenerateAudioConfig) {
  const mediaUrlPrefix = config.mediaUrlPrefix ?? "/media";
  const provider = createAudioProvider(config.provider);

  return defineTool({
    name: "generate_audio",
    label: "生成语音",
    description:
      `用 ${provider.name} 把口播/台词文本合成为语音（TTS）。返回可在网页播放的音频地址。` +
      "适合为带货视频单独生成口播旁白。",
    promptSnippet: `generate_audio: 用 ${provider.name} 合成口播语音(TTS)`,
    promptGuidelines: [
      "需要把一段台词/口播变成人声时用 generate_audio；text 传要朗读的文字。",
      "可指定 gender(male/female) 或 voice_id 控制音色。",
    ],
    parameters: Type.Object({
      text: Type.String({ description: "要朗读的口播/台词文本" }),
      gender: Type.Optional(Type.String({ description: "音色性别 male/female，默认 female" })),
      voice_id: Type.Optional(Type.String({ description: "指定音色 id（可选）" })),
      duration_sec: Type.Optional(Type.Number({ description: "期望时长秒数，默认 10" })),
      seed: Type.Optional(Type.Integer({ description: "随机种子" })),
    }),

    async execute(_toolCallId, params, signal, onUpdate) {
      const emit = (d: AssetDetails) =>
        onUpdate?.({ content: [{ type: "text", text: d.message ?? d.status }], details: d });
      try {
        emit({ kind: "audio", status: "generating", provider: provider.name, message: localize("Generating speech…", "语音合成中…") });

        const result = await provider.generate({
          text: params.text,
          gender: params.gender,
          voiceId: params.voice_id,
          durationSec: params.duration_sec,
          seed: params.seed,
          mediaDir: config.mediaDir,
          signal,
          onProgress: (p) =>
            emit({ kind: "audio", status: "generating", provider: provider.name, message: p.message }),
        });

        const localUrl = `${mediaUrlPrefix}/${result.fileName}`;
        const durationSec = (result.meta as any)?.durationSec as number | undefined;
        const timestamps = (result.meta as any)?.timestamps;
        config.onGenerated?.({ url: localUrl, durationSec, timestamps });

        const durText = durationSec != null ? `，约 ${durationSec}s` : "";
        return {
          content: [
            {
              type: "text",
              text: inEnglish() ? `Speech ready: ${localUrl}${durationSec != null ? " (" + durationSec + " s)" : ""}${timestamps ? " with timestamps" : ""}` :
                `语音已生成：${localUrl}${durText}` +
                (timestamps ? "（含时间戳，可用于音驱视频对齐）" : ""),
            },
          ],
          details: {
            kind: "audio",
            status: "done",
            localUrl,
            sourceUrl: result.sourceUrl,
            provider: provider.name,
            durationSec,
            timestamps,
            params: { gender: params.gender ?? "female" },
            message: localize("Speech ready", "语音已生成"),
          } satisfies AssetDetails,
        };
      } catch (err) {
        const msg = err instanceof ModelAPIError || err instanceof Error ? err.message : String(err);
        throw new Error(localize(`Speech generation failed (${provider.name}): ${msg}`, `语音生成失败（${provider.name}）：${msg}`));
      }
    },
  });
}
