import { localize } from "../language.js";
/**
 * generate_image —— 图片生成工具（默认 seedream / Volcengine Ark）。
 * 可用作带货首帧图/分镜图/商品场景图。若会话上传了商品图，可作为参考图（图生图）。
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createImageProvider } from "../providers/index.js";
import { ModelAPIError } from "../providers/http.js";
import { logGeneration } from "../genLog.js";
import type { AssetDetails } from "./assetDetails.js";
import { resolveMediaRef } from "./mediaRef.js";

export interface GenerateImageConfig {
  mediaDir: string;
  mediaUrlPrefix?: string;
  provider?: string;
  /** 会话上传的商品图，可作为图生图参考。 */
  getReferenceImage?: () => string | undefined;
}

export function createGenerateImageTool(config: GenerateImageConfig) {
  const mediaUrlPrefix = config.mediaUrlPrefix ?? "/media";
  const provider = createImageProvider(config.provider);

  return defineTool({
    name: "generate_image",
    label: "生成图片",
    description:
      `用 ${provider.name} 生成图片（可用于带货首帧图/商品场景图/分镜图）。` +
      "若用户上传了商品图，可作为参考图做图生图。返回可在网页显示的图片地址。",
    promptSnippet: `generate_image: 用 ${provider.name} 生成图片`,
    promptGuidelines: [
      "需要一张静态图（首帧/场景/分镜）时用 generate_image；需要视频时用 generate_video。",
      "prompt 要具体描述画面、主体、风格、构图；竖屏带货常用 1440x2560。",
    ],
    parameters: Type.Object({
      prompt: Type.String({ description: "图片生成 prompt：主体、场景、风格、构图、光影。" }),
      size: Type.Optional(
        Type.String({ description: "尺寸 WxH，如 1440x2560(竖屏) / 2560x1440(横屏)，默认竖屏" }),
      ),
      use_reference_image: Type.Optional(
        Type.Boolean({ description: "是否用用户上传的商品图作参考(图生图)，默认 true" }),
      ),
      reference_image: Type.Optional(
        Type.String({
          description:
            "参考图地址（图生图）：可传 /media/xxx 本地地址（如 download_media 下载的网络图）或 https/data URI。" +
            "传了则用它作参考，优先于用户上传的商品图；网络 URL 图请先用 download_media 下载再传本地地址。",
        }),
      ),
      seed: Type.Optional(Type.Integer({ description: "随机种子" })),
    }),

    async execute(_toolCallId, params, signal, onUpdate) {
      // 显式 reference_image（本地 /media 或 URL/data）优先；否则回退到会话上传的商品图
      const ref =
        params.use_reference_image === false
          ? undefined
          : resolveMediaRef(params.reference_image, config.mediaDir) ?? config.getReferenceImage?.();
      const emit = (d: AssetDetails) =>
        onUpdate?.({ content: [{ type: "text", text: d.message ?? d.status }], details: d });

      const t0 = Date.now();
      const logInputs = {
        size: params.size,
        seed: params.seed,
        reference_image: params.reference_image,
        // 未显式传 reference_image 但用了会话上传的商品图作参考
        usedSessionProduct: !params.reference_image && !!ref,
      };
      try {
        emit({ kind: "image", status: "submitting", provider: provider.name, message: localize("Generating image…", "生成图片中…") });

        const result = await provider.generate({
          prompt: params.prompt,
          size: params.size,
          seed: params.seed,
          referenceImageUrl: ref,
          mediaDir: config.mediaDir,
          signal,
          onProgress: (p) =>
            emit({ kind: "image", status: "generating", provider: provider.name, message: p.message }),
        });
        logGeneration(config.mediaDir, {
          kind: "image",
          source: "tool",
          provider: provider.name,
          prompt: params.prompt,
          inputs: logInputs,
          result: { fileName: result.fileName, sourceUrl: result.sourceUrl },
          ms: Date.now() - t0,
        });

        const localUrl = `${mediaUrlPrefix}/${result.fileName}`;
        return {
          content: [{ type: "text", text: localize(`Image ready: ${localUrl}`, `图片已生成：${localUrl}`) }],
          details: {
            kind: "image",
            status: "done",
            localUrl,
            sourceUrl: result.sourceUrl,
            prompt: params.prompt,
            provider: provider.name,
            usedFirstFrame: !!ref,
            params: { size: params.size ?? "(默认)" },
            message: localize("Image ready", "图片已生成"),
          } satisfies AssetDetails,
        };
      } catch (err) {
        const msg = err instanceof ModelAPIError || err instanceof Error ? err.message : String(err);
        logGeneration(config.mediaDir, {
          kind: "image",
          source: "tool",
          provider: provider.name,
          prompt: params.prompt,
          inputs: logInputs,
          error: msg,
          ms: Date.now() - t0,
        });
        throw new Error(localize(`Image generation failed (${provider.name}): ${msg}`, `图片生成失败（${provider.name}）：${msg}`));
      }
    },
  });
}
