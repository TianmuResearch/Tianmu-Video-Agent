/**
 * 媒体/ffmpeg 工具（叶子模块，无项目内依赖，避免循环引用）。
 * MEDIA_DIR + 抽帧/抽音轨/时长探测，供 index.ts 与 providers/mimoAnalyze.ts 共用。
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
/** 仓库根：server/src -> ../../ | server/dist -> ../../ */
const REPO_ROOT = resolve(__dirname, "..", "..");
export const MEDIA_DIR = resolve(REPO_ROOT, process.env.MEDIA_DIR ?? "media");

export function runCmd(cmd: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { stdio: "ignore" });
    const t = setTimeout(() => {
      p.kill("SIGKILL");
      rej(new Error(`${cmd} 超时`));
    }, timeoutMs);
    p.on("error", (e) => {
      clearTimeout(t);
      rej(e);
    });
    p.on("close", (code) => {
      clearTimeout(t);
      code === 0 ? res() : rej(new Error(`${cmd} 退出码 ${code}`));
    });
  });
}

/** ffprobe 取时长（秒） */
export function probeDuration(file: string): Promise<number> {
  return new Promise((res) => {
    const p = spawn("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]);
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("close", () => res(Number(out.trim()) || 0));
    p.on("error", () => res(0));
  });
}

/** 按固定帧率抽帧（默认每秒 2 帧，缩放到 512 宽，设上限防过长），返回帧文件绝对路径。outDir 默认全局，可传租户目录 */
export async function extractKeyframes(
  videoPath: string,
  fps = 2,
  maxFrames = 60,
  outDir: string = MEDIA_DIR,
): Promise<string[]> {
  mkdirSync(outDir, { recursive: true });
  const dur = await probeDuration(videoPath);
  const n = dur > 0 ? Math.min(maxFrames, Math.max(1, Math.ceil(dur * fps))) : maxFrames;
  const base = `refframe_${randomUUID()}`;
  const pattern = join(outDir, `${base}_%03d.jpg`);
  await runCmd(
    "ffmpeg",
    ["-i", videoPath, "-vf", `fps=${fps},scale=512:-1`, "-frames:v", String(n), "-y", pattern],
    120000,
  );
  const frames: string[] = [];
  for (let i = 1; i <= n; i++) {
    const f = join(outDir, `${base}_${String(i).padStart(3, "0")}.jpg`);
    if (existsSync(f)) frames.push(f);
  }
  return frames;
}

/** content-type / URL 后缀 → 文件扩展名（用于下载命名） */
function pickExt(url: string, contentType?: string): string {
  const byType: Record<string, string> = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
  };
  const ct = (contentType || "").split(";")[0].trim().toLowerCase();
  if (byType[ct]) return byType[ct];
  const m = /\.(jpg|jpeg|png|webp|gif|mp4|webm|mov)(?:[?#]|$)/i.exec(url);
  return m ? `.${m[1].toLowerCase()}` : ".bin";
}

/** 内网/保留/云元数据 IP 判定（SSRF 防护） */
function isBlockedIp(ip: string): boolean {
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip; // IPv4-mapped IPv6
  if (isIP(v4) === 4) {
    const o = v4.split(".").map(Number);
    if (o.length !== 4 || o.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = o;
    if (a === 0 || a === 10 || a === 127) return true; // 本机/私网
    if (a === 172 && b >= 16 && b <= 31) return true; // 私网
    if (a === 192 && b === 168) return true; // 私网
    if (a === 169 && b === 254) return true; // 链路本地 + AWS 元数据 169.254.169.254
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT，含阿里云元数据 100.100.100.200
    return false;
  }
  const s = ip.toLowerCase();
  if (s === "::1" || s === "::" || s === "0:0:0:0:0:0:0:1") return true; // 本机
  if (s.startsWith("fe80") || s.startsWith("fc") || s.startsWith("fd")) return true; // 链路本地/唯一本地
  return false;
}

/** 校验 URL 目标是公网地址（解析出 IP 逐个查），否则抛错——防 SSRF */
async function assertPublicUrl(u: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    throw new Error("非法 URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("仅支持 http/https");
  const host = parsed.hostname.replace(/^\[|\]$/g, ""); // 去 IPv6 方括号
  const ips = isIP(host) ? [host] : (await lookup(host, { all: true })).map((r) => r.address);
  if (!ips.length) throw new Error("域名无法解析");
  for (const ip of ips) {
    if (isBlockedIp(ip)) throw new Error(`拒绝访问内网/元数据地址（${host} → ${ip}）——SSRF 防护`);
  }
}

/**
 * 下载 http/https 图片/视频到 MEDIA_DIR，返回本地文件名/路径/大小。
 * 供 download_media 工具用。⚠️ 内置 SSRF 防护：逐跳解析 IP，拒绝内网/云元数据地址、手动跟随重定向并重校验。
 */
export async function downloadToMedia(
  url: string,
  opts?: {
    maxBytes?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    mediaDir?: string;
    /**
     * 附加请求头。短视频平台的 CDN 会校验 User-Agent 和 Referer（防盗链），
     * 不带就直接 403。**逐跳带同一组头**——重定向到 CDN 那一跳才是真正被校验的那次。
     */
    headers?: Record<string, string>;
    /** 落盘文件名后缀。URL 形如 `/playwm/?video_id=xxx` 时推断不出扩展名 */
    ext?: string;
  },
): Promise<{ fileName: string; filePath: string; bytes: number; contentType?: string }> {
  if (!/^https?:\/\//i.test(url)) throw new Error("仅支持 http/https 链接");
  const dir = opts?.mediaDir ?? MEDIA_DIR;
  const maxBytes = opts?.maxBytes ?? 30 * 1024 * 1024; // 30MB 上限
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (opts?.signal) opts.signal.addEventListener("abort", onAbort);
  const timer = setTimeout(() => ac.abort(), opts?.timeoutMs ?? 30000);
  try {
    // 逐跳校验 + 手动重定向（防重定向绕过 SSRF）
    let current = url;
    let res: Response | undefined;
    for (let hop = 0; hop <= 5; hop++) {
      await assertPublicUrl(current);
      res = await fetch(current, { signal: ac.signal, redirect: "manual", headers: opts?.headers });
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        current = new URL(res.headers.get("location") as string, current).toString();
        continue;
      }
      break;
    }
    if (!res) throw new Error("重定向次数过多");
    if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
    const contentType = res.headers.get("content-type") ?? undefined;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0) throw new Error("下载内容为空");
    // 按 Content-Length 校验完整性（防截断：残缺 mp4 会 moov 缺失、无法播放/转码）
    const cl = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(cl) && cl > 0 && buf.byteLength !== cl)
      throw new Error(`下载不完整：收到 ${buf.byteLength} / 预期 ${cl} 字节`);
    if (buf.byteLength > maxBytes)
      throw new Error(`文件过大（>${Math.round(maxBytes / 1024 / 1024)}MB）`);
    const fileName = `dl_${randomUUID()}${opts?.ext ?? pickExt(url, contentType)}`;
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, fileName);
    writeFileSync(filePath, buf);
    return { fileName, filePath, bytes: buf.byteLength, contentType };
  } finally {
    clearTimeout(timer);
    if (opts?.signal) opts.signal.removeEventListener("abort", onAbort);
  }
}

export interface AssembleShot {
  videoPath: string; // 分镜视频本地文件绝对路径
  voicePath?: string; // 该拍口播音频本地文件（可无）
}
export interface AssembleOptions {
  shots: AssembleShot[];
  bgmPath?: string; // 全局 BGM 本地文件（可无）
  bgmVolume?: number; // BGM 音量（0–1），默认 0.25
  width?: number; // 输出宽，默认 720
  height?: number; // 输出高，默认 1280（竖屏）
  fps?: number; // 默认 30
  mediaDir?: string; // 输出目录（默认全局，可传租户 media）
}

/**
 * 组装成片（硬切拼接 + 每拍口播按拍对齐 + 一条全局 BGM）。
 * 分镜按序硬切拼接、统一缩放到 WxH/fps；每拍口播补静音/裁剪到该拍时长后顺序拼成人声轨；
 * BGM 循环并压低音量，与人声混音。返回输出文件名（在 MEDIA_DIR）。
 */
export async function assembleVideo(opts: AssembleOptions): Promise<string> {
  const { shots } = opts;
  if (!shots.length) throw new Error("assemble：至少需要 1 个分镜");
  const W = opts.width ?? 720;
  const H = opts.height ?? 1280;
  const FPS = opts.fps ?? 30;
  const bgmVol = opts.bgmVolume ?? 0.25;

  for (const s of shots) {
    if (!existsSync(s.videoPath)) throw new Error(`分镜视频不存在：${s.videoPath}`);
    if (s.voicePath && !existsSync(s.voicePath)) throw new Error(`口播音频不存在：${s.voicePath}`);
  }
  if (opts.bgmPath && !existsSync(opts.bgmPath)) throw new Error(`BGM 不存在：${opts.bgmPath}`);

  // 逐拍时长（用于口播对齐 + 总时长）
  const durs: number[] = [];
  for (const s of shots) durs.push((await probeDuration(s.videoPath)) || 0);
  const total = durs.reduce((a, b) => a + b, 0);
  if (total <= 0) throw new Error("assemble：分镜总时长为 0（视频可能损坏）");

  // 逐拍是否自带音轨：音驱(tianmu-video)/原生音后端的分镜已把对齐音频烘进视频，
  // 没有单独 voice 时应保留这条内嵌音轨，而不是被 concat(a=0) 丢掉后出静音片。
  const embedded: boolean[] = [];
  for (const s of shots) embedded.push(await probeHasAudio(s.videoPath));

  const args: string[] = [];
  for (const s of shots) args.push("-i", s.videoPath); // 0..N-1
  const voiceInputIdx: Record<number, number> = {}; // shotIdx -> ffmpeg input idx
  shots.forEach((s, i) => {
    if (s.voicePath) {
      voiceInputIdx[i] = args.length / 2; // 当前已 push 的 -i 组数
      args.push("-i", s.voicePath);
    }
  });
  let bgmIdx = -1;
  if (opts.bgmPath) {
    bgmIdx = args.length / 2;
    args.push("-i", opts.bgmPath);
  }

  const fc: string[] = [];
  // 视频：统一缩放/补边/帧率 → 硬切拼接
  shots.forEach((_, i) => {
    fc.push(
      `[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,` +
        `pad=${W}:${H}:-1:-1:color=black,setsar=1,fps=${FPS},format=yuv420p[v${i}]`,
    );
  });
  fc.push(`${shots.map((_, i) => `[v${i}]`).join("")}concat=n=${shots.length}:v=1:a=0[vout]`);

  // 有单独口播、或有分镜自带内嵌音轨，都需要建人声轨（否则整片静音）
  const hasAudio = shots.some((s, i) => s.voicePath != null || embedded[i]);
  let audioOut = "";
  if (hasAudio) {
    // 每拍音频来源优先级：单独 voice > 视频内嵌音轨(音驱) > 静音；统一补静音/裁剪到该拍时长后顺序拼成人声轨
    shots.forEach((s, i) => {
      const d = durs[i].toFixed(3);
      if (s.voicePath != null) {
        fc.push(`[${voiceInputIdx[i]}:a]aresample=44100,apad,atrim=0:${d},asetpts=N/SR/TB[a${i}]`);
      } else if (embedded[i]) {
        fc.push(`[${i}:a]aresample=44100,apad,atrim=0:${d},asetpts=N/SR/TB[a${i}]`);
      } else {
        fc.push(`anullsrc=r=44100:cl=stereo,atrim=0:${d},asetpts=N/SR/TB[a${i}]`);
      }
    });
    fc.push(`${shots.map((_, i) => `[a${i}]`).join("")}concat=n=${shots.length}:v=0:a=1[voice]`);
    audioOut = "[voice]";
  }
  if (bgmIdx >= 0) {
    fc.push(
      `[${bgmIdx}:a]aresample=44100,aloop=loop=-1:size=2000000000,` +
        `atrim=0:${total.toFixed(3)},volume=${bgmVol}[bgm]`,
    );
    if (hasAudio) {
      fc.push(`[voice][bgm]amix=inputs=2:duration=first:normalize=0[aout]`);
      audioOut = "[aout]";
    } else {
      audioOut = "[bgm]";
    }
  }

  const out = `compose_${randomUUID()}.mp4`;
  const outDir = opts.mediaDir ?? MEDIA_DIR;
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, out);
  args.push("-filter_complex", fc.join(";"));
  args.push("-map", "[vout]");
  if (audioOut) args.push("-map", audioOut);
  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", String(FPS));
  if (audioOut) args.push("-c:a", "aac", "-b:a", "128k");
  args.push("-movflags", "+faststart", "-y", outPath);

  await runCmd("ffmpeg", args, 300000);
  if (!existsSync(outPath)) throw new Error("assemble：ffmpeg 未产出文件");
  return out;
}

/** 探测文件是否含音轨（供 concat 补静音 / mux 判断 mix 是否可行） */
export function probeHasAudio(file: string): Promise<boolean> {
  return new Promise((res) => {
    const p = spawn("ffprobe", [
      "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", file,
    ]);
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("close", () => res(out.trim().length > 0));
    p.on("error", () => res(false));
  });
}

/**
 * 轻量剪辑：裁剪一段（start/duration 或 start/end）。统一重编码为竖屏兼容参数。
 * 返回输出文件名（在 outDir，默认 MEDIA_DIR）。
 */
export async function trimVideo(opts: {
  videoPath: string;
  start?: number; // 起点秒，默认 0
  end?: number; // 终点秒（绝对），与 duration 二选一
  duration?: number; // 截取时长秒，优先于 end
  mediaDir?: string;
}): Promise<string> {
  if (!existsSync(opts.videoPath)) throw new Error(`视频不存在：${opts.videoPath}`);
  const start = Math.max(0, opts.start ?? 0);
  let dur = opts.duration;
  if (dur == null && opts.end != null) dur = opts.end - start;
  if (dur != null && dur <= 0) throw new Error("trim：截取时长必须 > 0（检查 start/end/duration）");

  const outDir = opts.mediaDir ?? MEDIA_DIR;
  mkdirSync(outDir, { recursive: true });
  const out = `edit_trim_${randomUUID()}.mp4`;
  const outPath = join(outDir, out);
  const args = ["-ss", start.toFixed(3), "-i", opts.videoPath];
  if (dur != null) args.push("-t", dur.toFixed(3));
  args.push(
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
    "-movflags", "+faststart", "-y", outPath,
  );
  await runCmd("ffmpeg", args, 180000);
  if (!existsSync(outPath)) throw new Error("trim：ffmpeg 未产出文件");
  return out;
}

/**
 * 裁剪一段**纯音频**（供把整条 BGM 分段驱动逐拍视频）。任意容器抽音轨 → wav（pcm 16bit/44.1k/立体声）。
 * 用输出侧 -ss（先解码再 seek）保证卡点精度。返回输出文件名（在 outDir，默认 MEDIA_DIR）。
 */
export async function trimAudio(opts: {
  audioPath: string;
  start?: number; // 起点秒，默认 0
  end?: number; // 终点秒（绝对），与 duration 二选一
  duration?: number; // 截取时长秒，优先于 end
  mediaDir?: string;
}): Promise<string> {
  if (!existsSync(opts.audioPath)) throw new Error(`音频不存在：${opts.audioPath}`);
  const start = Math.max(0, opts.start ?? 0);
  let dur = opts.duration;
  if (dur == null && opts.end != null) dur = opts.end - start;
  if (dur != null && dur <= 0) throw new Error("trim_audio：截取时长必须 > 0（检查 start/end/duration）");

  const outDir = opts.mediaDir ?? MEDIA_DIR;
  mkdirSync(outDir, { recursive: true });
  const out = `audio_trim_${randomUUID()}.wav`;
  const outPath = join(outDir, out);
  // -i 在前、-ss 在后 = 输出侧精确 seek；-vn 丢视频只留音轨
  const args = ["-i", opts.audioPath, "-vn", "-ss", start.toFixed(3)];
  if (dur != null) args.push("-t", dur.toFixed(3));
  args.push("-acodec", "pcm_s16le", "-ar", "44100", "-ac", "2", "-y", outPath);
  await runCmd("ffmpeg", args, 120000);
  if (!existsSync(outPath)) throw new Error("trim_audio：ffmpeg 未产出文件");
  return out;
}

/**
 * 顺序拼接多段视频（保留各自音轨；无音轨的补静音）。统一缩放/补边/帧率后 concat。
 * 与 assembleVideo 的区别：不做逐拍口播对齐、不混 BGM，只是把成片首尾相接。
 */
export async function concatVideos(opts: {
  videoPaths: string[];
  width?: number; // 默认 720
  height?: number; // 默认 1280
  fps?: number; // 默认 30
  mediaDir?: string;
}): Promise<string> {
  const paths = opts.videoPaths;
  if (paths.length < 2) throw new Error("concat：至少需要 2 段视频");
  for (const p of paths) if (!existsSync(p)) throw new Error(`视频不存在：${p}`);
  const W = opts.width ?? 720;
  const H = opts.height ?? 1280;
  const FPS = opts.fps ?? 30;

  const hasAud: boolean[] = [];
  const durs: number[] = [];
  for (const p of paths) {
    hasAud.push(await probeHasAudio(p));
    durs.push((await probeDuration(p)) || 0);
  }

  const args: string[] = [];
  for (const p of paths) args.push("-i", p);
  const fc: string[] = [];
  paths.forEach((_, i) => {
    fc.push(
      `[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,` +
        `pad=${W}:${H}:-1:-1:color=black,setsar=1,fps=${FPS},format=yuv420p[v${i}]`,
    );
    if (hasAud[i]) {
      fc.push(`[${i}:a]aresample=44100[a${i}]`);
    } else {
      fc.push(`anullsrc=r=44100:cl=stereo,atrim=0:${Math.max(0.04, durs[i]).toFixed(3)},asetpts=N/SR/TB[a${i}]`);
    }
  });
  fc.push(
    `${paths.map((_, i) => `[v${i}][a${i}]`).join("")}concat=n=${paths.length}:v=1:a=1[vout][aout]`,
  );

  const outDir = opts.mediaDir ?? MEDIA_DIR;
  mkdirSync(outDir, { recursive: true });
  const out = `edit_concat_${randomUUID()}.mp4`;
  const outPath = join(outDir, out);
  args.push(
    "-filter_complex", fc.join(";"),
    "-map", "[vout]", "-map", "[aout]",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", String(FPS),
    "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "-y", outPath,
  );
  await runCmd("ffmpeg", args, 300000);
  if (!existsSync(outPath)) throw new Error("concat：ffmpeg 未产出文件");
  return out;
}

/**
 * 给视频配音轨：replace 用新音频替换原声；mix 与原声混音（视频本无声则自动退化为 replace）。
 * 新音频按视频时长补静音/裁剪对齐。视频流直接 copy（不重编码，快）。
 */
export async function muxAudio(opts: {
  videoPath: string;
  audioPath: string;
  mode?: "replace" | "mix"; // 默认 replace
  audioVolume?: number; // 新音频音量，默认 1
  mediaDir?: string;
}): Promise<string> {
  if (!existsSync(opts.videoPath)) throw new Error(`视频不存在：${opts.videoPath}`);
  if (!existsSync(opts.audioPath)) throw new Error(`音频不存在：${opts.audioPath}`);
  const vol = opts.audioVolume ?? 1;
  const vdur = (await probeDuration(opts.videoPath)) || 0;
  let mode = opts.mode ?? "replace";
  if (mode === "mix" && !(await probeHasAudio(opts.videoPath))) mode = "replace"; // 无原声，mix 退化

  const clip = vdur > 0 ? `,apad,atrim=0:${vdur.toFixed(3)}` : "";
  const fc: string[] = [];
  if (mode === "mix") {
    fc.push(`[1:a]aresample=44100,volume=${vol}[add]`);
    fc.push(`[0:a][add]amix=inputs=2:duration=first:normalize=0${clip}[a]`);
  } else {
    fc.push(`[1:a]aresample=44100,volume=${vol}${clip}[a]`);
  }

  const outDir = opts.mediaDir ?? MEDIA_DIR;
  mkdirSync(outDir, { recursive: true });
  const out = `edit_mux_${randomUUID()}.mp4`;
  const outPath = join(outDir, out);
  const args = [
    "-i", opts.videoPath, "-i", opts.audioPath,
    "-filter_complex", fc.join(";"),
    "-map", "0:v", "-map", "[a]",
    "-c:v", "copy", "-c:a", "aac", "-b:a", "128k",
    "-movflags", "+faststart", "-y", outPath,
  ];
  await runCmd("ffmpeg", args, 180000);
  if (!existsSync(outPath)) throw new Error("mux_audio：ffmpeg 未产出文件");
  return out;
}

/** 抽某一时刻的一帧为封面图（jpg/png）。返回输出文件名。 */
export async function extractThumbnail(opts: {
  videoPath: string;
  at?: number; // 时刻秒，默认 0
  width?: number; // 缩放宽（保持比例），不传则原尺寸
  format?: "jpg" | "png"; // 默认 jpg
  mediaDir?: string;
}): Promise<string> {
  if (!existsSync(opts.videoPath)) throw new Error(`视频不存在：${opts.videoPath}`);
  const at = Math.max(0, opts.at ?? 0);
  const fmt = opts.format ?? "jpg";
  const outDir = opts.mediaDir ?? MEDIA_DIR;
  mkdirSync(outDir, { recursive: true });
  const out = `edit_thumb_${randomUUID()}.${fmt}`;
  const outPath = join(outDir, out);
  const args = ["-ss", at.toFixed(3), "-i", opts.videoPath, "-frames:v", "1"];
  if (opts.width) args.push("-vf", `scale=${opts.width}:-1`);
  if (fmt === "jpg") args.push("-q:v", "2");
  args.push("-y", outPath);
  await runCmd("ffmpeg", args, 60000);
  if (!existsSync(outPath)) throw new Error("thumbnail：ffmpeg 未产出文件");
  return out;
}

/** 抽音轨为 mp3（供音视频拆解）；无音轨返回 undefined。outDir 默认全局，可传租户目录 */
export async function extractAudio(videoPath: string, outDir: string = MEDIA_DIR): Promise<string | undefined> {
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, `refaudio_${randomUUID()}.mp3`);
  try {
    await runCmd("ffmpeg", ["-i", videoPath, "-vn", "-acodec", "libmp3lame", "-q:a", "4", "-y", out], 120000);
    return existsSync(out) ? out : undefined;
  } catch {
    return undefined; // 视频可能无音轨
  }
}

export interface HtmlSfxCue {
  path: string; // 音效文件绝对路径
  at: number; // 成片绝对时间（秒）
  volume?: number;
}
export interface RenderHtmlOptions {
  html: string;
  durationSec: number;
  width?: number;
  height?: number;
  bgmPath?: string;
  bgmVolume?: number;
  sfx?: HtmlSfxCue[];
  outDir?: string; // 成片输出目录（默认全局，可传租户 media）；sfx/bgm 素材仍从共享 media 读
}

/**
 * 从模板 HTML 自动解析音效时间线（DURS/durs + ENTER 里的 sfx('name',delay)）。
 * 依赖本项目 HTML 动效 模板结构；解析不到则返回默认。
 */
export function parseHtmlAudioTimeline(
  html: string,
): { durationSec: number; bgmPath?: string; sfx: HtmlSfxCue[] } {
  const durMatch = /(?:DURS|durs)\s*[:=]\s*\[([\d,\s]+)\]/.exec(html);
  const durs = durMatch ? durMatch[1].split(",").map((n) => Number(n.trim())).filter((n) => n > 0) : [];
  const total = durs.reduce((a, b) => a + b, 0);
  // 逐个 ENTER 回调体：()=>{ ... }
  const bodies = [...html.matchAll(/\(\)\s*=>\s*\{([^}]*)\}/g)].map((m) => m[1]);
  const sfx: HtmlSfxCue[] = [];
  const starts: number[] = [];
  let acc = 0;
  for (const d of durs) { starts.push(acc); acc += d; }
  bodies.forEach((body, i) => {
    const start = starts[i] ?? 0; // ms
    for (const m of body.matchAll(/sfx\(\s*'([\w-]+)'\s*(?:,\s*(\d+))?\s*\)/g)) {
      const name = m[1];
      const delay = m[2] ? Number(m[2]) : 0;
      sfx.push({ path: join(MEDIA_DIR, "sfx", `${name}.mp3`), at: (start + delay) / 1000, volume: 0.9 });
    }
  });
  const bgmPath = /media\/bgm\.mp3/.test(html) ? join(MEDIA_DIR, "bgm.mp3") : undefined;
  return { durationSec: total > 0 ? total / 1000 : 16, bgmPath, sfx };
}

/**
 * 把 HTML 动画渲染成 mp4：puppeteer 无头 Chrome 录纯画面 → ffmpeg 按时间线混入 SFX/BGM。
 * 临时 HTML 写到仓库根，使其内部 media/ 相对路径可解析。返回 MEDIA_DIR 下的文件名。
 * 需系统 Chrome（CHROME_PATH 覆盖）+ ffmpeg。
 */
export async function renderHtmlToVideo(opts: RenderHtmlOptions): Promise<string> {
  const W = opts.width ?? 720;
  const H = opts.height ?? 1280;
  const dur = Math.max(1, opts.durationSec);
  const chrome =
    process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (!existsSync(chrome)) throw new Error(`找不到 Chrome（设 CHROME_PATH）：${chrome}`);

  const outDir = opts.outDir ?? MEDIA_DIR; // 成片落此目录；sfx/bgm 素材仍从共享 MEDIA_DIR 读
  mkdirSync(outDir, { recursive: true });
  const tmpHtml = join(REPO_ROOT, `_render_${randomUUID()}.html`);
  const tmpWebm = join(outDir, `_render_${randomUUID()}.webm`);
  // 注入满屏样式：模板的 .stage 是居中卡片，录屏要让它铺满竖屏视口（去圆角/阴影/留白）
  const fullBleed =
    "<style>html,body{margin:0!important;padding:0!important;background:#000!important;overflow:hidden!important}" +
    ".stage{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;" +
    "max-width:none!important;min-width:0!important;aspect-ratio:auto!important;border-radius:0!important;" +
    "box-shadow:none!important;transform:none!important}</style>";
  writeFileSync(tmpHtml, opts.html + fullBleed, "utf8");

  try {
    const { default: puppeteer } = await import("puppeteer-core");
    const browser = await puppeteer.launch({
      executablePath: chrome,
      headless: true,
      args: [
        "--autoplay-policy=no-user-gesture-required",
        "--no-sandbox",
        "--disable-dev-shm-usage", // 容器 /dev/shm 默认仅 64MB，不加会崩
        "--mute-audio",
      ],
    });
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
      await page.goto("file://" + tmpHtml, { waitUntil: "load" });
      const rec = await (page as any).screencast({ path: tmpWebm });
      await new Promise((r) => setTimeout(r, dur * 1000 + 400));
      await rec.stop();
    } finally {
      await browser.close();
    }
  } finally {
    try { unlinkSync(tmpHtml); } catch { /* ignore */ }
  }
  if (!existsSync(tmpWebm)) throw new Error("HTML 录制失败：无输出");

  // 混音（BGM + 按时间线的 SFX）并转 mp4
  const out = `render_${randomUUID()}.mp4`;
  const outPath = join(outDir, out);
  const sfx = (opts.sfx ?? []).filter((s) => existsSync(s.path));
  const hasBgm = !!(opts.bgmPath && existsSync(opts.bgmPath));
  const hasAudio = hasBgm || sfx.length > 0;

  const args: string[] = ["-i", tmpWebm];
  if (hasBgm) args.push("-i", opts.bgmPath!);
  for (const s of sfx) args.push("-i", s.path);

  if (hasAudio) {
    const fc: string[] = [];
    const mix: string[] = [];
    let idx = 1;
    if (hasBgm) {
      fc.push(`[${idx}:a]aresample=44100,aloop=loop=-1:size=2000000000,atrim=0:${dur.toFixed(3)},volume=${opts.bgmVolume ?? 0.55}[bg]`);
      mix.push("[bg]");
      idx++;
    }
    sfx.forEach((s, i) => {
      const ms = Math.max(0, Math.round(s.at * 1000));
      fc.push(`[${idx}:a]aresample=44100,adelay=${ms}|${ms},volume=${s.volume ?? 0.9}[s${i}]`);
      mix.push(`[s${i}]`);
      idx++;
    });
    fc.push(`${mix.join("")}amix=inputs=${mix.length}:duration=first:normalize=0,atrim=0:${dur.toFixed(3)}[a]`);
    args.push("-filter_complex", fc.join(";"), "-map", "0:v", "-map", "[a]", "-c:a", "aac", "-b:a", "128k");
  } else {
    args.push("-map", "0:v");
  }
  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "30", "-t", dur.toFixed(3), "-movflags", "+faststart", "-y", outPath);
  await runCmd("ffmpeg", args, 300000);
  try { unlinkSync(tmpWebm); } catch { /* ignore */ }
  if (!existsSync(outPath)) throw new Error("渲染失败：ffmpeg 无输出");
  return out;
}
