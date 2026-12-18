import { localize } from "../language.js";
/**
 * media_edit —— 对已生成/已下载的视频做轻量剪辑：裁剪、拼接、配音轨、抽封面。
 * 定位：成片之后的局部处理（剪掉一段 / 首尾相接 / 换配音 / 取封面图）。
 * 整片「分镜+口播+BGM」的编排组装走 execute_workflow 工作流（decompose-script-to-workflow 技能）。
 *
 * 安全边界（不给通用 ffmpeg）：
 * - 所有输入地址一律经 toLocal 解析：/media/xxx → 本租户 media 内实文件；http(s) → 走带 SSRF 防护的 downloadToMedia。
 * - 输出文件名恒由服务端 randomUUID 生成、固定落 config.mediaDir，不接受模型指定路径。
 * - 只暴露枚举 op + 结构化参数，命令行由服务端拼装，模型无法拼任意 ffmpeg 参数。
 */
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  concatVideos,
  downloadToMedia,
  extractThumbnail,
  muxAudio,
  trimVideo,
} from "../media.js";

/** /media/xxx → 本地绝对路径（basename 归一到 mediaDir，挡越界）；http(s) → 下载到本地。取不到返回 undefined */
async function toLocal(
  ref: string | undefined,
  mediaDir: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!ref) return undefined;
  if (/^https?:\/\//i.test(ref)) {
    const r = await downloadToMedia(ref, { signal, mediaDir });
    return r.filePath;
  }
  const p = join(mediaDir, basename(ref.replace(/^\/+/, "")));
  return existsSync(p) ? p : undefined;
}

export function createMediaEditTool(config: { mediaDir: string; mediaUrlPrefix?: string }) {
  const prefix = config.mediaUrlPrefix ?? "/media";
  return defineTool({
    name: "media_edit",
    label: "剪辑视频",
    description:
      "对已有视频做轻量剪辑（不重新生成画面）：trim 裁剪一段、concat 顺序拼接多段、" +
      "mux_audio 给视频换/混配音轨、thumbnail 抽某一时刻的封面图。" +
      "各地址传 generate_video/generate_audio/download_media 得到的 /media 本地地址。" +
      "整片「分镜+口播+BGM」编排组装请走 execute_workflow 工作流；本工具用于成片后的局部处理。",
    promptSnippet: "media_edit: 视频裁剪/拼接/配音/抽封面",
    promptGuidelines: [
      "op=trim：裁 video 的 [start, start+duration] 或 [start, end]（秒）。",
      "op=concat：把 videos（按序，≥2 段）首尾相接为一条；各段自带音轨会保留，无音轨补静音。",
      "op=mux_audio：给 video 配 audio；mode=replace 换掉原声、mode=mix 与原声混音；音频按视频时长对齐。",
      "op=thumbnail：抽 video 在 at 秒的一帧为封面图（jpg/png）。",
    ],
    parameters: Type.Object({
      op: Type.Union(
        [
          Type.Literal("trim"),
          Type.Literal("concat"),
          Type.Literal("mux_audio"),
          Type.Literal("thumbnail"),
        ],
        { description: "操作类型：trim 裁剪 / concat 拼接 / mux_audio 配音轨 / thumbnail 抽封面" },
      ),
      video: Type.Optional(Type.String({ description: "单段视频地址（trim/mux_audio/thumbnail 用）" })),
      videos: Type.Optional(
        Type.Array(Type.String(), { description: "多段视频地址，按拼接顺序（concat 用，≥2）" }),
      ),
      audio: Type.Optional(Type.String({ description: "音频地址（mux_audio 用）" })),
      start: Type.Optional(Type.Number({ description: "trim 起点秒，默认 0" })),
      end: Type.Optional(Type.Number({ description: "trim 终点秒（绝对），与 duration 二选一" })),
      duration: Type.Optional(Type.Number({ description: "trim 截取时长秒，优先于 end" })),
      at: Type.Optional(Type.Number({ description: "thumbnail 时刻秒，默认 0" })),
      mode: Type.Optional(
        Type.Union([Type.Literal("replace"), Type.Literal("mix")], {
          description: "mux_audio 模式：replace 换声 / mix 混音，默认 replace",
        }),
      ),
      volume: Type.Optional(Type.Number({ description: "mux_audio 新音频音量 0–1+，默认 1" })),
      format: Type.Optional(
        Type.Union([Type.Literal("jpg"), Type.Literal("png")], {
          description: "thumbnail 输出格式，默认 jpg",
        }),
      ),
      width: Type.Optional(Type.Integer({ description: "输出宽：concat 画幅默认 720；thumbnail 缩放宽默认原尺寸" })),
      height: Type.Optional(Type.Integer({ description: "concat 输出高，默认 1280（竖屏）" })),
    }),

    async execute(_toolCallId, params, signal) {
      const md = config.mediaDir;

      if (params.op === "trim") {
        const videoPath = await toLocal(params.video, md, signal);
        if (!videoPath) throw new Error(`trim：视频取不到：${params.video ?? "(未传 video)"}`);
        const fileName = await trimVideo({
          videoPath,
          start: params.start,
          end: params.end,
          duration: params.duration,
          mediaDir: md,
        });
        const localUrl = `${prefix}/${fileName}`;
        return {
          content: [{ type: "text", text: `已裁剪：${localUrl}` }],
          details: { kind: "video", status: "done", localUrl, message: localize("Trimmed", "已裁剪") },
        };
      }

      if (params.op === "concat") {
        const refs = params.videos ?? [];
        if (refs.length < 2) throw new Error("concat：需要至少 2 段视频（videos）");
        const paths: string[] = [];
        for (const [i, ref] of refs.entries()) {
          const p = await toLocal(ref, md, signal);
          if (!p) throw new Error(`concat：第 ${i + 1} 段视频取不到：${ref}`);
          paths.push(p);
        }
        const fileName = await concatVideos({
          videoPaths: paths,
          width: params.width,
          height: params.height,
          mediaDir: md,
        });
        const localUrl = `${prefix}/${fileName}`;
        return {
          content: [{ type: "text", text: `已拼接 ${paths.length} 段：${localUrl}` }],
          details: { kind: "video", status: "done", localUrl, message: localize("Clips joined", "已拼接") },
        };
      }

      if (params.op === "mux_audio") {
        const videoPath = await toLocal(params.video, md, signal);
        if (!videoPath) throw new Error(`mux_audio：视频取不到：${params.video ?? "(未传 video)"}`);
        const audioPath = await toLocal(params.audio, md, signal);
        if (!audioPath) throw new Error(`mux_audio：音频取不到：${params.audio ?? "(未传 audio)"}`);
        const fileName = await muxAudio({
          videoPath,
          audioPath,
          mode: params.mode,
          audioVolume: params.volume,
          mediaDir: md,
        });
        const localUrl = `${prefix}/${fileName}`;
        return {
          content: [{ type: "text", text: `已配音轨（${params.mode ?? "replace"}）：${localUrl}` }],
          details: { kind: "video", status: "done", localUrl, message: localize("Audio track added", "已配音轨") },
        };
      }

      // thumbnail
      const videoPath = await toLocal(params.video, md, signal);
      if (!videoPath) throw new Error(`thumbnail：视频取不到：${params.video ?? "(未传 video)"}`);
      const fileName = await extractThumbnail({
        videoPath,
        at: params.at,
        width: params.width,
        format: params.format,
        mediaDir: md,
      });
      const localUrl = `${prefix}/${fileName}`;
      return {
        content: [{ type: "text", text: `已抽封面（${(params.at ?? 0).toFixed(1)}s）：${localUrl}` }],
        details: { kind: "image", status: "done", localUrl, message: localize("Cover frame extracted", "已抽封面") },
      };
    },
  });
}
