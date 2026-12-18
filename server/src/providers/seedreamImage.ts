import { localize } from "../language.js";
/**
 * Volcengine Ark Seedream 图片生成（对应 volcengine_seedream.py）。
 * OpenAI 兼容：POST {base}/images/generations，Bearer ARK_API_KEY。
 * 返回 data[0].b64_json 或 data[0].url，保存到 media。
 */
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ModelAPIError, downloadToFile, env, postJson } from "./http.js";
import type { GenResult, ImageGenOptions, ImageProvider } from "./types.js";

const DEFAULT_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";
const DEFAULT_MODEL = "doubao-seedream-5-0-260128";
const DEFAULT_SIZE = "1440x2560"; // 竖屏，适合带货首帧
const MIN_PIXELS = 3_686_400;

function baseUrl(): string {
  return (env("TIANMU_VOLCENGINE_BASE_URL") || DEFAULT_BASE_URL).replace(/\/$/, "");
}
function apiKey(): string {
  return env("TIANMU_VOLCENGINE_API_KEY") || env("ARK_API_KEY");
}
function model(): string {
  return env("TIANMU_VOLCENGINE_SEEDREAM_MODEL") || DEFAULT_MODEL;
}

function normalizeSize(size?: string): string {
  const def = env("TIANMU_VOLCENGINE_SEEDREAM_SIZE") || DEFAULT_SIZE;
  if (!size || size === "auto") return def;
  const m = size.toLowerCase().split("x");
  if (m.length === 2 && m.every((p) => /^\d+$/.test(p.trim()))) {
    const w = Number(m[0]);
    const h = Number(m[1]);
    if (w * h < MIN_PIXELS) return def;
    return `${w}x${h}`;
  }
  return size;
}

export class SeedreamImageProvider implements ImageProvider {
  readonly name = "seedream";

  async generate(opts: ImageGenOptions): Promise<GenResult> {
    const key = apiKey();
    if (!key) {
      throw new ModelAPIError(
        "缺少 Volcengine ARK key：请设置 TIANMU_VOLCENGINE_API_KEY 或 ARK_API_KEY",
      );
    }
    opts.onProgress?.({ status: "submitting", message: localize("Generating image…", "正在生成图片…") });

    const body: Record<string, unknown> = {
      model: model(),
      prompt: opts.prompt || "",
      size: normalizeSize(opts.size),
      response_format: env("TIANMU_VOLCENGINE_SEEDREAM_RESPONSE_FORMAT") || "b64_json",
      watermark: false,
      sequential_image_generation: "disabled",
      seed: opts.seed,
    };
    if (opts.referenceImageUrl) body.image = opts.referenceImageUrl;

    const { status, json, text } = await postJson(`${baseUrl()}/images/generations`, body, {
      headers: { Authorization: `Bearer ${key}` },
      timeoutMs: Number(env("TIANMU_VOLCENGINE_TIMEOUT_SECONDS", "1200")) * 1000,
    });
    if (status !== 200) {
      throw new ModelAPIError(
        `Seedream 生成失败 HTTP ${status}: ${json?.error?.message ?? text?.slice(0, 300)}`,
        status,
        text,
      );
    }

    // data 可能是 data[] 或 {data:[]}
    const container = json?.data;
    const arr = Array.isArray(container?.data) ? container.data : container;
    const first = Array.isArray(arr) ? arr[0] : undefined;
    if (!first || typeof first !== "object") {
      throw new ModelAPIError("Seedream 响应缺少 data[0]", status, text);
    }

    const fileName = `${randomUUID()}.png`;
    const filePath = join(opts.mediaDir, fileName);

    if (typeof first.b64_json === "string" && first.b64_json) {
      await writeFile(filePath, Buffer.from(first.b64_json, "base64"));
      return { fileName, meta: { model: body.model, size: body.size } };
    }
    if (typeof first.url === "string" && first.url) {
      await downloadToFile(first.url, filePath);
      return { fileName, sourceUrl: first.url, meta: { model: body.model, size: body.size } };
    }
    throw new ModelAPIError("Seedream 响应既无 b64_json 也无 url", status, text);
  }
}
