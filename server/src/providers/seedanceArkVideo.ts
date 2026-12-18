import { localize } from "../language.js";
/**
 * Volcengine Ark Seedance 2.0 视频生成（对应 seedance.py）。
 * 异步：POST {base}/contents/generations/tasks -> 轮询 tasks/{id} -> content.video_url。
 * 支持首帧参考图（content 里加 image_url）。Bearer ARK_API_KEY，公网 volces.com。
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  ModelAPIError,
  downloadToFile,
  env,
  getJson,
  postJson,
  sleep,
} from "./http.js";
import type { GenResult, VideoGenOptions, VideoProvider } from "./types.js";

const DEFAULT_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";
const DEFAULT_MODEL = "doubao-seedance-2-0-fast-260128";
const OK = new Set(["succeeded", "success", "succeed"]);
const BAD = new Set(["failed", "fail", "error", "expired", "cancelled", "canceled"]);

function cfg() {
  return {
    baseUrl: (env("TIANMU_VOLCENGINE_BASE_URL") || DEFAULT_BASE_URL).replace(/\/$/, ""),
    apiKey: env("TIANMU_VOLCENGINE_API_KEY") || env("ARK_API_KEY"),
    model: env("TIANMU_VOLCENGINE_SEEDANCE_MODEL") || DEFAULT_MODEL,
    resolution: env("TIANMU_VOLCENGINE_SEEDANCE_RESOLUTION", "720p"),
    ratio: env("TIANMU_VOLCENGINE_SEEDANCE_RATIO", "9:16"),
    duration: Number(env("TIANMU_VOLCENGINE_SEEDANCE_DURATION", "5")) || 5,
    submitTimeout: Number(env("TIANMU_SEEDANCE_SUBMIT_TIMEOUT_SEC", "120")) * 1000,
    pollInterval: Number(env("TIANMU_SEEDANCE_POLL_INTERVAL_SEC", "10")) * 1000,
    pollTimeout: Number(env("TIANMU_SEEDANCE_POLL_TIMEOUT_SEC", "1800")) * 1000,
    downloadTimeout: Number(env("TIANMU_SEEDANCE_DOWNLOAD_TIMEOUT_SEC", "600")) * 1000,
    submitMaxRetry: Number(env("TIANMU_SEEDANCE_SUBMIT_MAX_RETRY", "3")) || 3,
    retrySleep: Number(env("TIANMU_SEEDANCE_RETRY_SLEEP_SEC", "5")) * 1000,
  };
}

export class SeedanceArkVideoProvider implements VideoProvider {
  readonly name = "seedance";
  readonly supportsFirstFrame = true;

  async generate(opts: VideoGenOptions): Promise<GenResult> {
    const c = cfg();
    if (!c.apiKey) throw new ModelAPIError(localize("Set TIANMU_VOLCENGINE_API_KEY or ARK_API_KEY for Seedance.", "Seedance 需要 TIANMU_VOLCENGINE_API_KEY 或 ARK_API_KEY"));
    if (!opts.prompt?.trim()) throw new ModelAPIError(localize("A Seedance prompt is required", "Seedance prompt 为空"));

    const headers = { Authorization: `Bearer ${c.apiKey}` };
    const content: any[] = [{ type: "text", text: opts.prompt.trim() }];
    if (opts.firstFrameUrl) {
      content.push({ type: "image_url", image_url: { url: opts.firstFrameUrl } });
    }
    const payload: Record<string, unknown> = {
      model: c.model,
      content,
      resolution: (opts.resolution || c.resolution).trim(),
      ratio: (opts.ratio || c.ratio).trim(),
      duration: opts.durationSec ? Math.round(opts.durationSec) : c.duration,
      watermark: false,
      seed: opts.seed,
    };

    // 提交（带重试）
    opts.onProgress?.({ status: "submitting", message: localize("Submitting the Seedance job…", "提交 Seedance 任务…") });
    let taskId = "";
    let lastText = "";
    let lastStatus = 0;
    for (let attempt = 1; attempt <= Math.max(1, c.submitMaxRetry); attempt++) {
      if (opts.signal?.aborted) throw new ModelAPIError(localize("Cancelled", "已取消"));
      const sub = await postJson(`${c.baseUrl}/contents/generations/tasks`, payload, {
        headers,
        timeoutMs: c.submitTimeout,
      });
      lastStatus = sub.status;
      lastText = sub.text;
      taskId = String(sub.json?.id ?? sub.json?.data?.id ?? "").trim();
      if (sub.status === 200 && taskId) break;
      if ([429, 500, 502, 503, 504].includes(sub.status) && attempt < c.submitMaxRetry) {
        await sleep(c.retrySleep, opts.signal);
        continue;
      }
      break;
    }
    if (!taskId) {
      throw new ModelAPIError(
        `Seedance 提交失败 status=${lastStatus} body=${lastText.slice(0, 400)}`,
        lastStatus,
        lastText,
      );
    }
    opts.onProgress?.({ status: "generating", message: localize("Job submitted. Generating video…", "任务已提交，生成中…") });

    const deadline = Date.now() + c.pollTimeout;
    let last: any = {};
    while (Date.now() < deadline) {
      if (opts.signal?.aborted) throw new ModelAPIError(localize("Cancelled", "已取消"));
      await sleep(c.pollInterval, opts.signal);
      const st = await getJson(`${c.baseUrl}/contents/generations/tasks/${taskId}`, {
        headers,
        timeoutMs: 30_000,
      });
      if (st.status === 200 && st.json && typeof st.json === "object") {
        last = st.json;
        const state = String(st.json.status ?? "").trim().toLowerCase();
        opts.onProgress?.({ status: "generating", message: localize(`Generating… ${state || "pending"}`, `生成中… ${state || "pending"}`) });
        if (OK.has(state)) {
          const url = String(st.json?.content?.video_url ?? "").trim();
          if (!url) throw new ModelAPIError("Seedance 完成但无 video_url", st.status, st.text);
          const fileName = `${randomUUID()}.mp4`;
          opts.onProgress?.({ status: "downloading", percent: 100, message: localize("Downloading video…", "下载视频…") });
          await downloadToFile(url, join(opts.mediaDir, fileName), {
            timeoutMs: c.downloadTimeout,
          });
          return { fileName, sourceUrl: url, meta: { taskId, model: c.model } };
        }
        if (BAD.has(state)) {
          throw new ModelAPIError(
            `Seedance 任务 ${taskId} ${state}: ${st.json.error ?? st.json.failure_reason ?? ""}`,
            st.status,
            st.text,
          );
        }
      }
    }
    throw new ModelAPIError(
      `Seedance 轮询超时（> ${Math.round(c.pollTimeout / 1000)}s）`,
      undefined,
      JSON.stringify(last).slice(0, 400),
    );
  }
}
