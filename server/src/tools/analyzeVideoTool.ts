/**
 * analyze_video —— 拆解用户上传的参考视频（音视频跨模态）。
 * 上传时 /api/analyze-video 已抽好关键帧 + 音轨并存入 pendingRefVideo；
 * 本工具取出它们调 MiMo-V2.5 做拆解，返回可迁移的结构骨架（画面 + 口播 + BGM + 音效）。
 * 由 agent 在 video-analysis 技能里显式调用，轨迹可见。
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { analyzeAudioVideo } from "../providers/mimoAnalyze.js";
import { pendingRefVideo } from "../refVideoStore.js";

export function createAnalyzeVideoTool(ctx: { sessionId: string; mediaDir?: string }) {
  return defineTool({
    name: "analyze_video",
    label: "拆解视频",
    description:
      "对用户刚上传的参考视频做音视频拆解——结合画面关键帧与音轨，返回可迁移复刻的「结构骨架」" +
      "（钩子/分镜节奏/景别运镜/卖点顺序/口播逐句与语气/BGM风格节奏/音效卡点/画面风格）。" +
      "仅当用户上传了参考视频、需要拆解或复刻其结构时调用；无需参数。",
    promptSnippet: "analyze_video: 拆解上传的参考视频（画面+音频）",
    promptGuidelines: [
      "用户上传参考视频后，用 analyze_video 拆解它，再基于返回的结构骨架整理复刻方案。",
    ],
    parameters: Type.Object({}),

    async execute(_toolCallId, _params, signal) {
      const p = pendingRefVideo.get(ctx.sessionId);
      if (!p) {
        throw new Error("没有待拆解的参考视频，请先上传一个视频再拆解。");
      }
      // 失败/空会抛错——不清除待拆解视频，便于用户直接重试
      const analysis = await analyzeAudioVideo({ videoPath: p.videoPath, mediaDir: ctx.mediaDir, signal });
      pendingRefVideo.delete(ctx.sessionId); // 仅成功后清除
      return { content: [{ type: "text", text: analysis }], details: {} };
    },
  });
}
