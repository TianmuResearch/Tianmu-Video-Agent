import { localize, inEnglish } from "../language.js";
/**
 * generate_video —— 视频生成工具。
 * 视频后端按会话动态选择（seedance / happyhorse / tianmu-video 音驱 / openrouter）。
 * 图生视频后端会用首帧图；音驱后端(tianmu-video)需要传入 audio。
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createVideoProvider } from "../providers/index.js";
import { ModelAPIError } from "../providers/http.js";
import { logGeneration } from "../genLog.js";
import type { AssetDetails } from "./assetDetails.js";
import { resolveMediaRef } from "./mediaRef.js";

export interface GenerateVideoConfig {
  mediaDir: string;
  mediaUrlPrefix?: string;
  /** 当前会话视频后端名（seedance/happyhorse/tianmu-video/openrouter）。 */
  getBackend?: () => string | undefined;
  /** 会话上传的商品首帧图。 */
  getFirstFrame?: () => string | undefined;
  /** 会话最近生成的音频地址（供音驱视频）。 */
  getAudio?: () => string | undefined;
}

export function createGenerateVideoTool(config: GenerateVideoConfig) {
  const mediaUrlPrefix = config.mediaUrlPrefix ?? "/media";

  return defineTool({
    name: "generate_video",
    label: "生成视频",
    description:
      "生成短视频。prompt 需覆盖画面、镜头、风格（及后端支持时的声音/口播）。" +
      "图生视频后端会用用户上传的商品图作【首帧】。" +
      "生成为异步过程，需要一到几分钟。返回可在网页播放的视频地址。",
    promptSnippet: "generate_video: 生成短视频（后端由会话选型决定）",
    promptGuidelines: [
      "调用 generate_video 前，必须已按当前技能设计好内容并获得用户明确确认。",
    ],
    parameters: Type.Object({
      prompt: Type.String({ description: "视频生成 prompt：画面主体与动作、镜头、风格（及声音，若后端支持）。" }),
      duration: Type.Optional(Type.Integer({ minimum: 2, maximum: 15, description: "时长秒数(2-15；tianmu-video 最短 2s，其它后端建议 ≥4s)" })),
      resolution: Type.Optional(Type.String({ description: "分辨率，如 720p" })),
      ratio: Type.Optional(Type.String({ description: "画幅比例，如 9:16 / 16:9" })),
      seed: Type.Optional(Type.Integer({ description: "随机种子" })),
      first_frame: Type.Optional(
        Type.String({
          description:
            "首帧参考图地址：可传 generate_image 生成的图(如 /media/xxx.png)或 https/data URI。不传则用用户上传的商品图。仅图生视频后端生效。",
        }),
      ),
      audio: Type.Optional(
        Type.String({
          description:
            "驱动音频地址：音驱视频(tianmu-video)后端必填，传 generate_audio 生成的音频(如 /media/xxx.wav)。不传则用会话最近生成的音频。",
        }),
      ),
      generate_audio: Type.Optional(
        Type.Boolean({
          description:
            "是否让模型自带音频（支持的后端如 ltx/openrouter，默认开）。工作流逐分镜生成时设 false 出静音片，避免与后期口播/BGM 打架。",
        }),
      ),
      reference_images: Type.Optional(
        Type.Array(
          Type.Object({
            frame_index: Type.Integer({
              minimum: 0,
              description: "该参考图对应的帧位置（0 起，列表内互不重复）。",
            }),
            image: Type.String({ description: "参考图地址：/media/xxx.png 或 https / data URI。" }),
          }),
          {
            description:
              "多参考帧：在指定帧位置绑定参考图，用于分段/多镜锁定一致性。仅 tianmu-video 后端生效；首帧请用 first_frame。",
          },
        ),
      ),
    }),

    async execute(_toolCallId, params, signal, onUpdate) {
      const provider = createVideoProvider(config.getBackend?.());
      const firstFrame = provider.supportsFirstFrame
        ? resolveMediaRef(params.first_frame, config.mediaDir) ?? config.getFirstFrame?.()
        : undefined;
      const audioUrl =
        resolveMediaRef(params.audio, config.mediaDir) ??
        resolveMediaRef(config.getAudio?.(), config.mediaDir);
      // 多参考帧：把每个引用归一成 provider 可用地址（本地 /media → data URI），解析不到的丢弃。
      const referenceFrames = (params.reference_images ?? [])
        .map((r) => ({ frameIndex: r.frame_index, url: resolveMediaRef(r.image, config.mediaDir) }))
        .filter((r): r is { frameIndex: number; url: string } => !!r.url);

      const emit = (d: AssetDetails) =>
        onUpdate?.({ content: [{ type: "text", text: d.message ?? d.status }], details: d });

      const t0 = Date.now();
      const logInputs = {
        duration: params.duration,
        resolution: params.resolution,
        ratio: params.ratio ?? "9:16",
        seed: params.seed,
        generate_audio: params.generate_audio,
        first_frame: params.first_frame, // 原始引用（未传则可能用了会话商品图）
        usedSessionFirstFrame: !params.first_frame && !!firstFrame,
        audio: params.audio,
        usedSessionAudio: !params.audio && !!audioUrl,
        reference_images: params.reference_images,
      };
      try {
        emit({
          kind: "video",
          status: "submitting",
          provider: provider.name,
          prompt: params.prompt,
          usedFirstFrame: !!firstFrame,
          message: inEnglish() ? `Submitting to ${provider.name}${firstFrame ? " with a first frame" : ""}${audioUrl ? " with audio" : ""}…` : `提交生成（${provider.name}${firstFrame ? "，含首帧" : ""}${audioUrl ? "，音驱" : ""}）…`,
        });

        const result = await provider.generate({
          prompt: params.prompt,
          durationSec: params.duration,
          resolution: params.resolution,
          ratio: params.ratio ?? "9:16", // 默认竖屏
          seed: params.seed,
          firstFrameUrl: firstFrame,
          audioUrl,
          referenceFrames,
          generateAudio: params.generate_audio,
          mediaDir: config.mediaDir,
          signal,
          onProgress: (p) =>
            emit({
              kind: "video",
              status: (p.status as AssetDetails["status"]) ?? "generating",
              percent: p.percent,
              provider: provider.name,
              message: p.message,
            }),
        });

        logGeneration(config.mediaDir, {
          kind: "video",
          source: "tool",
          provider: provider.name,
          prompt: params.prompt,
          inputs: logInputs,
          result: { fileName: result.fileName, sourceUrl: result.sourceUrl },
          ms: Date.now() - t0,
        });

        const localUrl = `${mediaUrlPrefix}/${result.fileName}`;
        const details: AssetDetails = {
          kind: "video",
          status: "done",
          percent: 100,
          localUrl,
          sourceUrl: result.sourceUrl,
          prompt: params.prompt,
          provider: provider.name,
          usedFirstFrame: !!firstFrame,
          params: {
            duration: params.duration ?? "(默认)",
            resolution: params.resolution ?? "(默认)",
            ratio: params.ratio ?? "9:16",
            first_frame: firstFrame ? "(图)" : undefined,
            audio: audioUrl ? "(音频)" : undefined,
          },
          message: localize("Video ready", "视频已生成"),
        };
        return {
          content: [{ type: "text", text: localize(`Video ready to play: ${localUrl}`, `视频已生成并可在网页播放：${localUrl}`) }],
          details,
        };
      } catch (err) {
        const msg = err instanceof ModelAPIError || err instanceof Error ? err.message : String(err);
        logGeneration(config.mediaDir, {
          kind: "video",
          source: "tool",
          provider: provider.name,
          prompt: params.prompt,
          inputs: logInputs,
          error: msg,
          ms: Date.now() - t0,
        });
        throw new Error(localize(`Video generation failed (${provider.name}): ${msg}`, `视频生成失败（${provider.name}）：${msg}`));
      }
    },
  });
}
