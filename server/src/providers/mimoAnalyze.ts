import { localize } from "../language.js";
/**
 * 音视频拆解 —— 抽关键帧(image_url) + 音轨(input_audio) 一起发给全模态模型做跨模态理解，
 * 产出结构化拆解文本，再由上层注入 agent 上下文（video-analysis 技能据此整理结构骨架）。
 * pi 只认 text+image，音频/视频过不了 pi，所以这里是**服务端独立调用**。
 *
 * 支持两条后端（由 MIMO_ANALYSIS_MODEL / ANALYSIS_PROVIDER 决定）：
 *  - openrouter（默认）：非流式，input_audio.data 用裸 base64。
 *  - dashscope：阿里云百炼 qwen-omni（如 qwen3.5-omni-plus）——**必须流式**、modalities:["text"]、
 *    input_audio.data 用 data URL（data:;base64,xxx）。用 DASHSCOPE_API_KEY / DASHSCOPE_BASE_URL。
 * 音轨分析需要所选模型支持音频输入。
 */
import { readFileSync } from "node:fs";
import { env, ModelAPIError } from "./http.js";
import { extractAudio, extractKeyframes } from "../media.js";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const DASHSCOPE_DEFAULT_BASE = "https://dashscope.aliyuncs.com/compatible-mode/v1";

const ANALYZE_PROMPT = `你是资深短视频拆片师。下面按时间顺序给你一条带货短视频的**关键帧(图片)**和**完整音轨(音频)**。请结合画面与声音，拆出可迁移复刻的「结构骨架」，用中文分点输出，至少覆盖：
1. 钩子：前 1–3 秒如何抓人（画面 + 开场口播话术）。
2. 分镜节奏：分几拍、每拍大致时长、景别与运镜走向、**每拍构图**（主体位置、正/侧/俯/仰视角、前景/背景层次、对称/三分/居中/留白等）、转场方式。
3. 卖点顺序：先讲什么后讲什么、如何演示、如何制造"想要"。
4. 口播逐句（**仅限音频里真实听到的人声台词**）：逐句转写并标注语气/情绪（如亲切、急促、种草）。**务必区分：画面上的文字/字幕/贴片是视觉信息、不是口播，不要把它当口播写进这里**。若音频中并无人声口播（如纯 BGM/音效），**本项留空即可，不要用画面文字或凭想象补足**。
5. 音乐与音效：BGM 风格与节奏/卡点、有无音效强调，以及音画如何配合。
6. 画面风格与画面文字：光影、色调、质感；以及画面上出现的**文字/字幕/贴片**（标题、卖点词、价格等）——单独、客观地罗列，不与口播混为一谈。
最后给一句"这条爆款的核心套路是什么"。只做客观拆解，不要编造听不到/看不到的内容；音频听不清就如实说明，不要用画面文字替代口播。`;

export interface AudioVideoAnalysisInput {
  videoPath: string; // 视频文件路径（内部用 ffmpeg 抽帧+抽音轨）
  maxFrames?: number; // 送给模型的帧上限（均匀采样），默认 16
  mediaDir?: string; // 抽帧/抽音轨的落盘目录（租户 media）
  signal?: AbortSignal;
}

/** 均匀采样，避免帧数过多导致 token 爆炸 */
function sampleFrames(paths: string[], max: number): string[] {
  if (paths.length <= max) return paths;
  const out: string[] = [];
  const step = (paths.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) out.push(paths[Math.round(i * step)]);
  return out;
}

/** 选后端：显式 ANALYSIS_PROVIDER 优先；否则按 model 名推断（qwen*omni → dashscope）。 */
function pickProvider(model: string): "openrouter" | "dashscope" {
  const explicit = (env("ANALYSIS_PROVIDER") || "").toLowerCase();
  if (explicit === "dashscope" || explicit === "openrouter") return explicit;
  return /qwen.*omni/i.test(model) ? "dashscope" : "openrouter";
}

/** 收 videoPath，内部抽帧+音轨，调全模态模型拆解，返回结构化拆解文本 */
export async function analyzeAudioVideo(input: AudioVideoAnalysisInput): Promise<string> {
  const model = env("MIMO_ANALYSIS_MODEL") || "xiaomi/mimo-v2.5";
  const provider = pickProvider(model);

  // 内部抽帧 + 抽音轨（两后端共用）
  const frames = await extractKeyframes(input.videoPath, 4, 60, input.mediaDir); // 每秒 4 帧，上限 60
  if (!frames.length) throw new Error(localize("Could not extract video frames. Check the file format and integrity.", "关键帧提取失败（视频可能损坏或格式不支持）"));
  const audioPath = await extractAudio(input.videoPath, input.mediaDir); // 无音轨则 undefined

  // 文本 + 关键帧（image_url data URL，两后端一致）
  const content: any[] = [{ type: "text", text: localize(
    `Analyze the chronological keyframes and audio track of this product video. Write the breakdown in English.
1. Describe the opening visual and spoken hook in the first 1–3 seconds.
2. For each shot, estimate its duration and describe framing, angle, camera movement, subject position, composition, depth, and transition.
3. List the selling points in order and explain how each is demonstrated.
4. Transcribe only audible speech, preserving the original words and noting tone. Leave this section empty if there is no speech.
5. Describe the music, beat, sound effects, and how cuts align with them.
6. Describe lighting, color, texture, and separately list visible captions or graphics.
Finish with a reusable structural recipe. Flag unclear audio or uncertain details.`, ANALYZE_PROMPT) }];
  for (const fp of sampleFrames(frames, input.maxFrames ?? 16)) {
    try {
      const b64 = readFileSync(fp).toString("base64");
      content.push({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}` } });
    } catch {
      /* 跳过读不到的帧 */
    }
  }
  // 音频：OpenRouter 用裸 base64；DashScope 用 data URL 前缀
  if (audioPath) {
    try {
      const b64 = readFileSync(audioPath).toString("base64");
      const data = provider === "dashscope" ? `data:;base64,${b64}` : b64;
      content.push({ type: "input_audio", input_audio: { data, format: "mp3" } });
    } catch {
      /* 无音轨则仅按画面拆解 */
    }
  }

  return provider === "dashscope"
    ? callDashScope(model, content, input.signal)
    : callOpenRouter(model, content, input.signal);
}

/** OpenRouter：非流式 chat/completions。 */
async function callOpenRouter(model: string, content: any[], signal?: AbortSignal): Promise<string> {
  const key = env("OPENROUTER_API_KEY");
  if (!key) throw new Error(localize("Set OPENROUTER_API_KEY to analyze a reference video.", "音视频拆解需要 OPENROUTER_API_KEY"));
  const res = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    // 有 reasoning 的模型会先花 token 思考；max_tokens 给足，否则 content 可能被 reasoning 吃空
    body: JSON.stringify({ model, messages: [{ role: "user", content }], max_tokens: 8000 }),
    ...(signal ? { signal } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new ModelAPIError(localize(`Video analysis failed with HTTP ${res.status}: ${text.slice(0, 200)}`, `音视频拆解失败 HTTP ${res.status}: ${text.slice(0, 200)}`), res.status, text);
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ModelAPIError(localize("Video analysis returned invalid JSON", "音视频拆解返回非 JSON"), res.status, text);
  }
  if (json?.error) throw new ModelAPIError(localize(`Video analysis failed: ${JSON.stringify(json.error).slice(0, 200)}`, `音视频拆解错误：${JSON.stringify(json.error).slice(0, 200)}`), res.status, text);
  const choice = json?.choices?.[0];
  const out = (choice?.message?.content ?? "").trim();
  if (!out) {
    const fr = choice?.finish_reason ?? "unknown";
    throw new ModelAPIError(`音视频拆解返回空（finish_reason=${fr}）——可能 token 不足或模型无输出，请重试。`, res.status, text);
  }
  return out;
}

/**
 * DashScope（阿里云百炼）qwen-omni：**必须流式**、modalities:["text"]。
 * 响应是 SSE，逐条累加 delta.content。base64 音频要求 < 10MB。
 */
async function callDashScope(model: string, content: any[], signal?: AbortSignal): Promise<string> {
  const key = env("DASHSCOPE_API_KEY");
  if (!key) throw new Error(localize("Set DASHSCOPE_API_KEY to analyze a reference video with Qwen Omni.", "qwen-omni 音视频拆解需要 DASHSCOPE_API_KEY（阿里云百炼）"));
  const base = (env("DASHSCOPE_BASE_URL") || DASHSCOPE_DEFAULT_BASE).replace(/\/$/, "");
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content }],
      modalities: ["text"], // 只要文本输出
      stream: true, // qwen-omni 强制流式
      stream_options: { include_usage: true },
      max_tokens: 8000,
    }),
    ...(signal ? { signal } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new ModelAPIError(localize(`Video analysis failed with HTTP ${res.status}: ${text.slice(0, 200)}`, `音视频拆解失败 HTTP ${res.status}: ${text.slice(0, 200)}`), res.status, text);

  // 解析 SSE：累加所有 data: 块里的 choices[0].delta.content
  let out = "";
  let sawErr: string | undefined;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("data:")) continue;
    const payload = t.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const j = JSON.parse(payload);
      if (j?.error) sawErr = JSON.stringify(j.error).slice(0, 200);
      const delta = j?.choices?.[0]?.delta;
      if (typeof delta?.content === "string") out += delta.content;
    } catch {
      /* 跳过非 JSON 行 */
    }
  }
  out = out.trim();
  if (!out) {
    throw new ModelAPIError(
      `音视频拆解返回空${sawErr ? `（${sawErr}）` : ""}——请检查 DASHSCOPE_API_KEY/base_url 与模型是否支持音频。`,
      res.status,
      text.slice(0, 500),
    );
  }
  return out;
}
