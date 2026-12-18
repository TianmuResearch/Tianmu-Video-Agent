/** Provider 选择器：视频默认 happyhorse，可切 hailuo(海螺3) / seedance / vidu / ltx(LTX2.3官方) / tianmu-video(音驱) / openrouter。 */
import { env } from "./http.js";
import { InternalVideoProvider } from "./internalVideo.js";
import { LtxVideoProvider } from "./ltxVideo.js";
import { MossAudioProvider } from "./mossAudio.js";
import { MossPlatformAudioProvider } from "./mossPlatformAudio.js";
import { OpenRouterVideoProvider } from "./openrouterVideo.js";
import { SeedanceArkVideoProvider } from "./seedanceArkVideo.js";
import { SeedreamImageProvider } from "./seedreamImage.js";
import { ViduVideoProvider } from "./viduVideo.js";
import type { AudioProvider, ImageProvider, VideoProvider } from "./types.js";

function happyhorseProvider(): VideoProvider {
  // happyhorse 走 OpenRouter 的 alibaba/happyhorse-1.1（支持首帧图 + 原生音频）
  return new OpenRouterVideoProvider({
    name: "happyhorse",
    model: env("TIANMU_HAPPYHORSE_MODEL") || "alibaba/happyhorse-1.1",
    generateAudio: true,
  });
}

function hailuoProvider(): VideoProvider {
  // hailuo 走 OpenRouter 的 minimax/hailuo-3（支持首帧图）
  return new OpenRouterVideoProvider({
    name: "hailuo",
    model: env("TIANMU_HAILUO_MODEL") || "minimax/hailuo-3",
    generateAudio: true,
  });
}

export function createVideoProvider(name?: string): VideoProvider {
  const key = (name || env("TIANMU_VIDEO_BACKEND", "happyhorse")).toLowerCase();
  switch (key) {
    case "seedance":
      return new SeedanceArkVideoProvider();
    case "hailuo":
    case "minimax":
      return hailuoProvider(); // MiniMax 海螺（走 OpenRouter）
    case "openrouter":
      return new OpenRouterVideoProvider();
    case "ltx":
      return new LtxVideoProvider(); // LTX2.3 官方平台（独立后端）
    case "vidu":
      return new ViduVideoProvider(); // Vidu（异步任务，首帧图）
    case "tianmu-video":
    case "tianmu_video":
    case "audio-driven":
      return new InternalVideoProvider(); // 天目自部署（首帧图/多参考帧 + 音驱，同步）
    case "happyhorse":
    default:
      return happyhorseProvider();
  }
}

/**
 * 当前视频后端的「模型档案」——注入 agent 上下文，供 video-generation 技能
 * 按模型差异（prompt-design.md §6）设计 prompt。key 归一化与 createVideoProvider 保持一致。
 */
export function describeVideoBackend(name?: string): { key: string; label: string; note: string } {
  const key = (name || env("TIANMU_VIDEO_BACKEND", "happyhorse")).toLowerCase();
  switch (key) {
    case "seedance":
      return {
        key: "seedance",
        label: `Seedance 2.0（字节，${env("TIANMU_VOLCENGINE_SEEDANCE_MODEL") || "doubao-seedance"}）`,
        note: "图生视频、支持原生音频（口播台词可写进 prompt）；按 §6 的 Seedance 规则设计（首帧只补图里没有的、不复刻网格/水印、不支持真实人脸→用 AI 模特）。",
      };
    case "hailuo":
    case "minimax":
      return {
        key: "hailuo",
        label: `海螺 hailuo-3（MiniMax，${env("TIANMU_HAILUO_MODEL") || "minimax/hailuo-3"}）`,
        note:
          "图生视频、单次直出（走 OpenRouter，首帧图作画幅与主体依据）；§6 无专属条目，遵循 §6 通用红线。" +
          "prompt 侧重主体一致性 + 单一运镜 + 明确动作节奏，别堆多镜头切换。",
      };
    case "openrouter": {
      const model = env("VIDEO_MODEL") || "bytedance/seedance-2.0-fast";
      return {
        key: "openrouter",
        label: `OpenRouter（${model}）`,
        note: model.includes("seedance")
          ? "Seedance 系，图生视频、支持原生音频；按 §6 Seedance 规则设计。"
          : "图生视频；参照 §6 通用红线设计。",
      };
    }
    case "ltx":
      return {
        key: "ltx",
        label: `LTX ${(env("LTX_MODEL") || "ltx-2-5-fast").replace(/^ltx-(\d)-(\d).*$/, "$1.$2")}（官方平台，${env("LTX_MODEL") || "ltx-2-5-fast"}）`,
        note:
          "文生/图生视频、支持原生音频；单次质量偏弱，适合用 decompose-script-to-workflow 工作流生成（逐分镜生成再组装，交 execute_workflow 跑完）。" +
          "prompt 按最佳实践写（见 decompose-script-to-workflow 技能目录下的 tianmu-video-prompt-enhance.md：主体→动作→单一运镜→氛围，一拍一动作一运镜）；" +
          "时长仅 6/8/10…秒；首帧支持公网 URL 或 base64。",
      };
    case "vidu":
      return {
        key: "vidu",
        label: `Vidu（${env("TIANMU_VIDU_MODEL") || "vidu"}）`,
        note:
          "图生视频、单次直出（异步任务，首帧图作画幅与主体依据）；本接入不走原生音频，口播/BGM 交由 tts + assemble 后期配。" +
          "§6 无专属条目，遵循 §6 通用红线；首帧支持 视频服务可访问 URL 或 base64，时长默认 5 秒左右。",
      };
    case "tianmu-video":
    case "tianmu_video":
    case "audio-driven":
      return {
        key: "tianmu-video",
        label: "天目视频（tianmu-video，自部署）",
        note:
          "自部署服务同步返回，**默认 AI2V（音频+首帧驱动出片）**：每拍都传一条 audio 来驱动——有口播传 tts 音频（口型/动作跟随）、无口播传 BGM（可用 trim_audio 切段逐拍卡点）；**不要让它自己生成音频**（不写 generate_audio:true）。首帧图与多参考帧（reference_images 指定帧位绑定参考图）可选，prompt 侧重画面与镜头。" +
          "时长按传入音频自动推导，不必显式给时长。单次偏短：需要长/多分镜时脚本仍走 video-generation，最后一步转 decompose-script-to-workflow 工作流（逐拍生成+组装，交 execute_workflow 跑完）。",
      };
    case "happyhorse":
    default:
      return {
        key: "happyhorse",
        label: `happyhorse-1.1（阿里，${env("TIANMU_HAPPYHORSE_MODEL") || "alibaba/happyhorse-1.1"}）`,
        note: "图生视频、支持原生音频（口播台词可写进 prompt，需要时可标 BGM 风格/卡点）；§6 无专属条目，遵循 §6 通用红线。",
      };
  }
}

export function createImageProvider(name?: string): ImageProvider {
  const key = (name || env("TIANMU_IMAGE_PROVIDER", "seedream")).toLowerCase();
  // 目前仅接入 seedream；预留扩展位
  switch (key) {
    case "seedream":
    case "volcengine":
    case "volcengine_seedream":
    default:
      return new SeedreamImageProvider();
  }
}

export function createAudioProvider(name?: string): AudioProvider {
  const key = (name || env("TIANMU_AUDIO_PROVIDER", "moss-platform")).toLowerCase();
  switch (key) {
    case "moss": // 自部署 Moss
      return new MossAudioProvider();
    case "moss-platform": // Moss 开放平台 api.mosi.cn（公网）
    case "mosi":
    default:
      return new MossPlatformAudioProvider();
  }
}

export type { AudioProvider, ImageProvider, VideoProvider } from "./types.js";
