import { localize } from "../language.js";
/** LTX 托管视频适配器。接口文档：https://docs.ltx.io/ */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ModelAPIError, deepFind, downloadToFile, env, findVideoUrl, getJson, postJson, sleep } from "./http.js";
import type { GenResult, VideoGenOptions, VideoProvider } from "./types.js";

const SUCCESS = new Set(["completed", "succeeded", "success", "done"]);
const FAILURE = new Set(["failed", "failure", "error", "canceled", "cancelled"]);
/** LTX 时长档位（fast 1080p）：6,8,…,20；取最近的合法偶数秒 */
const ALLOWED_DUR = [6, 8, 10, 12, 14, 16, 18, 20];

function cfg() {
  return {
    baseUrl: (env("LTX_BASE_URL") || "https://api.ltx.video").replace(/\/$/, ""),
    apiKey: env("LTX_API_KEY") || env("LTXV_API_KEY"),
    model: env("LTX_MODEL") || "ltx-2-5-fast",
    resolution: env("LTX_RESOLUTION"), // 可选覆盖
    pollInterval: Number(env("LTX_POLL_INTERVAL_SEC", "5")) * 1000,
    pollTimeout: Number(env("LTX_POLL_TIMEOUT_SEC", "1800")) * 1000,
    submitTimeout: 120_000,
    downloadTimeout: 600_000,
  };
}

/** ratio → LTX 分辨率字符串（默认 1080p）；已是 WxH 则原样 */
function toResolution(ratio: string | undefined, override: string): string {
  if (override) return override;
  const r = (ratio || "9:16").trim();
  if (/^\d+x\d+$/i.test(r)) return r.toLowerCase();
  if (r === "16:9") return "1920x1080";
  return "1080x1920"; // 9:16 竖屏默认
}

function clampDuration(sec: number | undefined): number {
  if (!sec) return ALLOWED_DUR[0];
  return ALLOWED_DUR.reduce((best, d) => (Math.abs(d - sec) < Math.abs(best - sec) ? d : best), ALLOWED_DUR[0]);
}

export class LtxVideoProvider implements VideoProvider {
  readonly name = "ltx";
  readonly supportsFirstFrame = true;

  async generate(opts: VideoGenOptions): Promise<GenResult> {
    const c = cfg();
    if (!c.apiKey) {
      throw new ModelAPIError(localize("Set LTX_API_KEY. Optionally set LTX_BASE_URL and LTX_MODEL.", "LTX 未配置：请设置 LTX_API_KEY（及可选 LTX_BASE_URL/LTX_MODEL）。"));
    }

    // LTX 的 image_uri 支持公网 URL 或 base64（data URI）；本地 /media 首帧已由上游转成 data URI，可直传
    const useImage = !!opts.firstFrameUrl;
    const endpoint = useImage ? "image-to-video" : "text-to-video";

    const payload: Record<string, unknown> = {
      prompt: opts.prompt,
      model: c.model,
      duration: clampDuration(opts.durationSec),
      resolution: toResolution(opts.ratio, c.resolution),
      generate_audio: opts.generateAudio ?? true,
    };
    if (useImage) payload.image_uri = opts.firstFrameUrl;

    const headers = { Authorization: `Bearer ${c.apiKey}` };
    opts.onProgress?.({ status: "submitting", message: localize(`Submitting to LTX ${endpoint}…`, `提交 LTX ${endpoint}…`) });
    const sub = await postJson(`${c.baseUrl}/v2/${endpoint}`, payload, { headers, timeoutMs: c.submitTimeout });
    const id = String(deepFind(sub.json, ["id", "job_id", "task_id"]) ?? "").trim();
    if ((sub.status !== 200 && sub.status !== 202) || !id) {
      throw new ModelAPIError(`LTX 提交失败 status=${sub.status} body=${sub.text.slice(0, 400)}`, sub.status, sub.text);
    }
    opts.onProgress?.({ status: "generating", message: localize("LTX is generating the video…", "任务已提交，LTX 生成中…") });

    const statusUrl = `${c.baseUrl}/v2/${endpoint}/${id}`;
    const deadline = Date.now() + c.pollTimeout;
    let last: any = {};
    while (Date.now() < deadline) {
      if (opts.signal?.aborted) throw new ModelAPIError(localize("Cancelled", "已取消"));
      await sleep(c.pollInterval, opts.signal);
      const st = await getJson(statusUrl, { headers, timeoutMs: 30_000 });
      if (st.status !== 200) continue;
      last = st.json;
      const state = String(deepFind(st.json, ["status", "state", "task_status"]) ?? "").trim().toLowerCase();
      opts.onProgress?.({ status: "generating", message: localize(`Generating… ${state || "pending"}`, `生成中… ${state || "pending"}`) });
      if (SUCCESS.has(state)) {
        const url = findVideoUrl(st.json);
        if (!url) throw new ModelAPIError("LTX 完成但无视频地址", st.status, st.text);
        const fileName = `${randomUUID()}.mp4`;
        opts.onProgress?.({ status: "downloading", percent: 100, message: localize("Downloading video…", "下载视频…") });
        await downloadToFile(url, join(opts.mediaDir, fileName), { timeoutMs: c.downloadTimeout });
        return { fileName, sourceUrl: url, meta: { id, model: c.model, endpoint } };
      }
      if (FAILURE.has(state)) {
        const err = deepFind(st.json, ["message", "msg", "error_message", "error"]);
        throw new ModelAPIError(`LTX 任务 ${id} ${state}: ${typeof err === "string" ? err : JSON.stringify(err ?? "")}`);
      }
    }
    throw new ModelAPIError(`LTX 轮询超时（> ${Math.round(c.pollTimeout / 1000)}s）`, undefined, JSON.stringify(last).slice(0, 400));
  }
}
