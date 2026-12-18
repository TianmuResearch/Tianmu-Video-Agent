import { localize } from "../language.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  ModelAPIError,
  deepFind,
  downloadToFile,
  env,
  findVideoUrl,
  getJson,
  postJson,
  sleep,
} from "./http.js";
import type { GenResult, VideoGenOptions, VideoProvider } from "./types.js";

const DEFAULT_BASE_URL = "";
const DEFAULT_MODEL = "";
const SUCCESS = new Set(["success", "succeed", "succeeded", "completed", "complete", "done"]);
const FAILURE = new Set(["failed", "failure", "error", "canceled", "cancelled", "expired"]);

function cfg() {
  return {
    baseUrl: (env("TIANMU_VIDU_BASE_URL") || DEFAULT_BASE_URL).replace(/\/$/, ""),
    apiKey: env("WQ_API_KEY") || env("TIANMU_VIDU_API_KEY"),
    model: env("TIANMU_VIDU_MODEL") || DEFAULT_MODEL,
    resolution: env("TIANMU_VIDU_RESOLUTION", "720p"),
    duration: Number(env("TIANMU_VIDU_DURATION", "5")) || 5,
    submitTimeout: Number(env("TIANMU_VIDU_SUBMIT_TIMEOUT_SEC", "120")) * 1000,
    pollInterval: Number(env("TIANMU_VIDU_POLL_INTERVAL_SEC", "8")) * 1000,
    pollTimeout: Number(env("TIANMU_VIDU_POLL_TIMEOUT_SEC", "1800")) * 1000,
    downloadTimeout: Number(env("TIANMU_VIDU_DOWNLOAD_TIMEOUT_SEC", "600")) * 1000,
  };
}

function errorText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export class ViduVideoProvider implements VideoProvider {
  readonly name = "vidu";
  readonly supportsFirstFrame = true;

  async generate(opts: VideoGenOptions): Promise<GenResult> {
    const c = cfg();
    if (!c.model || !c.baseUrl) throw new ModelAPIError(localize("Set TIANMU_VIDU_MODEL and TIANMU_VIDU_BASE_URL.", "请设置 TIANMU_VIDU_MODEL 和 TIANMU_VIDU_BASE_URL"));
    if (!c.apiKey) {
      throw new ModelAPIError(localize("Set WQ_API_KEY or TIANMU_VIDU_API_KEY for Vidu.", "Vidu 未配置：请设置 WQ_API_KEY（或 TIANMU_VIDU_API_KEY）。"));
    }
    if (!opts.prompt?.trim()) throw new ModelAPIError(localize("A Vidu prompt is required", "Vidu prompt 为空"));

    const authHeaders = { Authorization: `Bearer ${c.apiKey}` };
    const payload: Record<string, unknown> = {
      model: c.model,
      prompt: opts.prompt.trim(),
      // first_frame 接受服务可访问的 URL 或 data URI；画幅继承首帧。
      first_frame: opts.firstFrameUrl,
      resolution: (opts.resolution || c.resolution).trim(),
      duration: opts.durationSec ? Math.round(opts.durationSec) : c.duration,
    };

    opts.onProgress?.({ status: "submitting", message: localize("Submitting the Vidu job…", "提交 Vidu 视频任务…") });
    const sub = await postJson(
      `${c.baseUrl}/api/gateway/v1/videos/generations`,
      payload,
      {
        headers: { ...authHeaders, "X-Ks-Wq-Async": "enable" },
        timeoutMs: c.submitTimeout,
      },
    );
    const taskId = String(deepFind(sub.json, ["task_id", "taskId", "id"]) ?? "").trim();
    if (sub.status < 200 || sub.status >= 300 || !taskId) {
      throw new ModelAPIError(
        `Vidu 提交失败 status=${sub.status} body=${sub.text.slice(0, 400)}`,
        sub.status,
        sub.text,
      );
    }

    opts.onProgress?.({ status: "generating", message: localize("Vidu is generating the video…", "任务已提交，Vidu 生成中…") });
    const statusUrl =
      `${c.baseUrl}/api/gateway/v1/endpoints/${encodeURIComponent(c.model)}` +
      `/tasks/${encodeURIComponent(taskId)}`;
    const deadline = Date.now() + c.pollTimeout;
    let last: unknown = {};

    while (Date.now() < deadline) {
      if (opts.signal?.aborted) throw new ModelAPIError(localize("Cancelled", "已取消"));
      await sleep(c.pollInterval, opts.signal);
      const st = await getJson(statusUrl, { headers: authHeaders, timeoutMs: 30_000 });

      if (st.status < 200 || st.status >= 300) {
        if ([400, 401, 403, 404].includes(st.status)) {
          throw new ModelAPIError(
            `Vidu 查询任务失败 status=${st.status} body=${st.text.slice(0, 400)}`,
            st.status,
            st.text,
          );
        }
        opts.onProgress?.({
          status: "generating",
          message: localize(`Status check returned HTTP ${st.status}. Retrying…`, `查询暂时失败（HTTP ${st.status}），继续重试…`),
        });
        continue;
      }

      last = st.json;
      const state = String(
        deepFind(st.json, ["task_status", "taskStatus", "status", "state"]) ?? "",
      )
        .trim()
        .toLowerCase();
      opts.onProgress?.({ status: "generating", message: localize(`Generating… ${state || "pending"}`, `生成中… ${state || "pending"}`) });

      if (SUCCESS.has(state)) {
        const url = findVideoUrl(st.json);
        if (!url) throw new ModelAPIError("Vidu 完成但无视频地址", st.status, st.text);
        const fileName = `${randomUUID()}.mp4`;
        opts.onProgress?.({ status: "downloading", percent: 100, message: localize("Downloading the Vidu video…", "下载 Vidu 视频…") });
        await downloadToFile(url, join(opts.mediaDir, fileName), {
          timeoutMs: c.downloadTimeout,
        });
        return {
          fileName,
          sourceUrl: url,
          meta: { taskId, model: c.model },
        };
      }

      if (FAILURE.has(state)) {
        const detail = deepFind(st.json, [
          "failure_reason",
          "error_message",
          "message",
          "error",
          "msg",
        ]);
        throw new ModelAPIError(
          `Vidu 任务 ${taskId} ${state}${detail == null ? "" : `: ${errorText(detail)}`}`,
          st.status,
          st.text,
        );
      }
    }

    throw new ModelAPIError(
      `Vidu 轮询超时（> ${Math.round(c.pollTimeout / 1000)}s）`,
      undefined,
      JSON.stringify(last).slice(0, 400),
    );
  }
}
