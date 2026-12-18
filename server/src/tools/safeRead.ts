/**
 * 受限 read 工具：只允许读白名单目录，拒绝 .env / 越界 / 敏感文件。
 * 替换 pi 内置的无限制 read，堵住"prompt 注入 → read 偷密钥/别租户数据"的洞（多租户安全基线 A3）。
 *
 * 用 createReadToolDefinition 的可插拔 operations，在真正读文件前做路径守卫。
 */
import { readFile as fsReadFile, access as fsAccess, open as fsOpen, stat as fsStat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { extname, resolve, sep } from "node:path";
import { createReadToolDefinition } from "@earendil-works/pi-coding-agent";

/** 按像素和文件大小对图片降采样，控制送入模型的图像上下文大小。 */
const IMG_LONG_EDGE = 1024;
const IMG_MAX_BYTES = 400_000; // 分辨率探不到时的兜底判据

/** ffprobe 读图片分辨率；失败（无 ffprobe/非图）返回 null，调用方回退按字节判 */
function probeImageSize(absPath: string): Promise<{ w: number; h: number } | null> {
  return new Promise((res) => {
    const p = spawn("ffprobe", [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", absPath,
    ]);
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("error", () => res(null));
    p.on("close", () => {
      const m = /^(\d+)x(\d+)/.exec(out.trim());
      res(m ? { w: Number(m[1]), h: Number(m[2]) } : null);
    });
  });
}

/**
 * 一张图交给 pi 前的最终形态：mime + （降采样后才有的）字节。
 * readFile 与 detectImageMimeType 都走这里，**保证两者结论一致**——
 * 老实现里 detect 先返回 image/jpeg、readFile 里 ffmpeg 失败又回退原 PNG 字节，
 * mime 与内容不符会让模型侧解码失败。
 */
interface PreparedImage {
  mime: string;
  /** 仅当真的降采样成功时有值；否则原样读 */
  bytes?: Buffer;
}
const PREP_CACHE_MAX = 8;
const prepCache = new Map<string, PreparedImage | undefined>();

async function prepareImage(absPath: string): Promise<PreparedImage | undefined> {
  const mime = await detectImageMime(absPath);
  if (!mime) return undefined; // 非图片 → 走文本路径
  let key = absPath;
  try {
    const st = await fsStat(absPath);
    key = `${absPath}|${st.mtimeMs}|${st.size}`;
    const hit = prepCache.get(key);
    if (hit !== undefined) return hit;

    const dim = await probeImageSize(absPath);
    const oversize = dim ? Math.max(dim.w, dim.h) > IMG_LONG_EDGE : st.size > IMG_MAX_BYTES;
    let prepared: PreparedImage = { mime };
    if (oversize) {
      const jpg = await downscaleToJpeg(absPath);
      if (jpg) prepared = { mime: "image/jpeg", bytes: jpg };
    }
    if (prepCache.size >= PREP_CACHE_MAX) prepCache.delete(prepCache.keys().next().value as string);
    prepCache.set(key, prepared);
    return prepared;
  } catch {
    return { mime };
  }
}

/** ffmpeg 把图降采样为长边 ≤IMG_LONG_EDGE 的 JPEG，返回 buffer；失败返回 null（调用方回退原图） */
function downscaleToJpeg(absPath: string): Promise<Buffer | null> {
  return new Promise((res) => {
    const p = spawn("ffmpeg", [
      "-v", "error", "-i", absPath,
      // min(...) + decrease：只缩不放大；长边压到 IMG_LONG_EDGE，保持宽高比
      "-vf", `scale='min(${IMG_LONG_EDGE},iw)':'min(${IMG_LONG_EDGE},ih)':force_original_aspect_ratio=decrease`,
      "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "4", "pipe:1",
    ]);
    const chunks: Buffer[] = [];
    p.stdout.on("data", (d) => chunks.push(d));
    p.on("error", () => res(null));
    p.on("close", (code) => {
      const out = Buffer.concat(chunks);
      res(code === 0 && out.length > 0 ? out : null);
    });
  });
}

/**
 * 按文件头 magic bytes 嗅探图片类型（jpg/png/gif/webp/bmp）——pi 的 read 靠 operations.detectImageMimeType
 * 判定"图片走视觉附件 vs 文本 toString"。**不提供它 → pi 把图片也 toString("utf-8") 成乱码**。
 * pi 内部的 detectSupportedImageMimeTypeFromFile 未从包顶层导出，这里照同样逻辑自实现，不依赖内部路径。
 */
async function detectImageMime(filePath: string): Promise<string | undefined> {
  let fh;
  try {
    fh = await fsOpen(filePath, "r");
    const buf = Buffer.alloc(16);
    const { bytesRead } = await fh.read(buf, 0, 16, 0);
    const b = buf.subarray(0, bytesRead);
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
    if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
    if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "image/gif";
    if (b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP")
      return "image/webp";
    if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return "image/bmp";
    return undefined;
  } catch {
    return undefined;
  } finally {
    await fh?.close();
  }
}

/** 明确禁读的文件名（即便落在白名单目录内也拒） */
const DENY_NAMES = new Set([".env", ".env.local", ".env.production"]);
const DENY_EXT = new Set([".key", ".pem", ".pfx", ".p12"]);
/**
 * 非文本二进制媒体：视频/音频/未知类型（download_media 的 .bin 兜底）。
 * pi 的 read 只对图片(jpg/png/gif/webp/bmp)走视觉附件；这些会被 toString("utf-8") 成**乱码拼进上下文**，
 * 污染 session、白费 token。这类文件本就不该 read——直接把 /media 路径传给 generate 类 / assemble 工具即可。
 */
const DENY_MEDIA_EXT = new Set([".mp4", ".webm", ".mov", ".mp3", ".wav", ".m4a", ".bin"]);

/**
 * 造一个受限 read。
 * @param cwd 相对路径解析基准（保持与原来一致，如 REPO_ROOT，避免 `read media/x` 解析错）
 * @param allowedRoots 允许读取的绝对目录白名单；目标须落在其中之一，且非敏感文件
 */
export function createSafeReadTool(cwd: string, allowedRoots: string[]) {
  const roots = allowedRoots.map((r) => resolve(r));

  const guard = (absPath: string): void => {
    const p = resolve(absPath);
    const inRoot = roots.some((root) => p === root || p.startsWith(root + sep));
    if (!inRoot) {
      throw new Error(`拒绝读取：路径不在允许范围内（${p}）——仅可读技能/参考/媒体目录`);
    }
    const base = p.split(sep).pop() ?? "";
    if (DENY_NAMES.has(base) || base.startsWith(".env")) {
      throw new Error("拒绝读取：敏感配置文件（.env 等）不可读");
    }
    const ext = extname(p).toLowerCase();
    if (DENY_EXT.has(ext)) {
      throw new Error("拒绝读取：密钥/证书文件不可读");
    }
    if (DENY_MEDIA_EXT.has(ext)) {
      // 挡住"read 视频/音频→乱码进上下文"：明确告知该怎么用，防模型重试
      throw new Error(
        `这是媒体文件（${ext}），不要 read（会读出乱码污染上下文）。` +
          `直接把它的 /media 地址作参数传给工具：视频/音频交 generate_video 的 audio·video 或 media_edit；` +
          `图片作 generate_image 的 reference_image、generate_video 的 first_frame。需要"看"图片时才 read 图片本身（jpg/png，会作视觉附件）。`,
      );
    }
  };

  return createReadToolDefinition(resolve(cwd), {
    operations: {
      readFile: async (absolutePath: string) => {
        guard(absolutePath);
        // 大图先降采样成小 JPEG，避免整轮请求体被图撑爆；非大图或降采样失败则原样读
        const prepared = await prepareImage(absolutePath);
        if (prepared?.bytes) return prepared.bytes;
        return fsReadFile(absolutePath);
      },
      access: async (absolutePath: string) => {
        guard(absolutePath);
        await fsAccess(absolutePath);
      },
      // 关键：让 pi 识别图片走视觉附件，而非当文本 toString 成乱码。
      // 与 readFile 共用 prepareImage 的结论（同一份缓存），保证 mime 与实际字节永远一致。
      detectImageMimeType: async (absolutePath: string) => {
        guard(absolutePath);
        return (await prepareImage(absolutePath))?.mime;
      },
    },
  });
}
