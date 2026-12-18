/** 可选的 S3 兼容对象存储，供样片与分镜素材使用。 */
import { createReadStream, existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { Readable } from "node:stream";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { REPO_ROOT } from "./paths.js";

const env = (k: string): string | undefined => {
  const v = process.env[k];
  return v && v.trim() ? v.trim() : undefined;
};

export interface BlobConfig {
  endpoint: string;
  region: string;
  bucket: string;
  /** 所有对象的公共前缀，例如 video-assets */
  prefix: string;
  accessKeyId?: string;
  secretAccessKey?: string;
}

let cached: { cfg: BlobConfig; client: S3Client } | null | undefined;

/**
 * 读配置并建客户端。缺 endpoint/bucket 视为未启用（返回 null），
 * 不抛错——降级到本地是预期行为，不是故障。
 */
export function blobstore(): { cfg: BlobConfig; client: S3Client } | null {
  if (cached !== undefined) return cached;
  const endpoint = env("BS_ENDPOINT");
  const bucket = env("BS_BUCKET");
  if (!endpoint || !bucket) {
    cached = null;
    return null;
  }
  const cfg: BlobConfig = {
    endpoint,
    region: env("BS_REGION") ?? "us-east-1",
    bucket,
    prefix: (env("BS_PREFIX") ?? "video-assets").replace(/^\/+|\/+$/g, ""),
    accessKeyId: env("BS_ACCESS_KEY"),
    secretAccessKey: env("BS_SECRET_KEY"),
  };
  const signed = !!(cfg.accessKeyId && cfg.secretAccessKey);
  cached = {
    cfg,
    client: new S3Client({
      endpoint: cfg.endpoint,
      region: cfg.region,
      // BlobStore 只支持 path-style
      forcePathStyle: true,
      // ⚠️ 必须关掉自动校验和：AWS SDK v3 默认对流式 body 算 CRC32，并用
      // `aws-chunked` trailer 编码包裹请求体（`<hex长度>\r\n<数据>\r\n0\r\n…`）。
      // BlobStore 不解这层包装，会把分块框架当成对象内容一起存下来——
      // 表现为对象比原文件大几十字节、图片解不出、视频放不了。
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      ...(signed
        ? { credentials: { accessKeyId: cfg.accessKeyId!, secretAccessKey: cfg.secretAccessKey! } }
        : {
            // 匿名访问：桶开放读写时不需要 AK/SK。必须同时给一对空凭证和空签名器——
            // 只给空签名器的话，SDK 仍会走凭证链去找 AK/SK 并在找不到时抛错。
            credentials: { accessKeyId: "", secretAccessKey: "" },
            signer: { sign: async (req: unknown) => req as never },
          }),
    }),
  };
  return cached;
}

export function blobEnabled(): boolean {
  return blobstore() !== null;
}

/** 仓库内相对路径 → 对象 key。统一用 `/`，保留中文（S3 key 是 UTF-8 安全的） */
export function objectKey(relPath: string): string {
  const bs = blobstore();
  const prefix = bs ? bs.cfg.prefix : "video-assets";
  return `${prefix}/${relPath.split(/[\\/]/).filter(Boolean).join("/")}`;
}

// ─────────────────────────── 清单 ───────────────────────────

/**
 * 上传清单：记录哪些本地相对路径已经进了对象存储。
 *
 * 存在意义：剧本列表要判断「这条剧本有没有样片/封面」。文件挪走后本地 existsSync
 * 会失败，靠清单才能继续给出正确的存在性判断——否则整个库会变成「全部待补样片」。
 */
export interface BlobManifest {
  bucket: string;
  prefix: string;
  uploadedAt: string;
  /** 相对仓库根的路径 → { key, size, contentType } */
  files: Record<string, { key: string; size: number; contentType: string }>;
}

const MANIFEST_PATH = join(REPO_ROOT, ".pi", "blobstore-manifest.json");
let manifestCache: BlobManifest | null | undefined;

export function manifest(): BlobManifest | null {
  if (manifestCache !== undefined) return manifestCache;
  try {
    manifestCache = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as BlobManifest;
  } catch {
    manifestCache = null;
  }
  return manifestCache;
}

/** 清缓存，供上传脚本写完清单后让在线服务立即看到 */
export function reloadManifest(): void {
  manifestCache = undefined;
}

/**
 * 绝对路径 → 清单里的 key（相对仓库根，`/` 分隔）。
 *
 * **必须先解软链**：租户技能目录是指向 `.pi/skillhub/<剧本>` 的软链，
 * 直接 relative 会算出 `data/tenants/.../samples/x.mp4`，与清单里的
 * `.pi/skillhub/.../samples/x.mp4` 对不上，导致回落 BlobStore 失效。
 *
 * 文件本身可能已不在本地（正是要回落的场景），所以只对**最深的、真实存在的
 * 祖先目录**做 realpath，再把剩余路径段接回来。
 */
export function repoRelKey(absPath: string): string {
  let dir = dirname(absPath);
  const tail = [basename(absPath)];
  while (dir !== dirname(dir) && !existsSync(dir)) {
    tail.unshift(basename(dir));
    dir = dirname(dir);
  }
  let real = dir;
  try {
    real = realpathSync(dir);
  } catch {
    /* 取不到就用原路径 */
  }
  let root = REPO_ROOT;
  try {
    root = realpathSync(REPO_ROOT);
  } catch {
    /* 同上 */
  }
  return relative(root, join(real, ...tail)).split(/[\\/]/).join("/");
}

/** 资源是否可用：本地有，或已上传到 BlobStore（查清单） */
export function assetExists(absPath: string): boolean {
  if (existsSync(absPath)) return true;
  return !!manifest()?.files[repoRelKey(absPath)];
}

// ─────────────────────────── 取流 ───────────────────────────

export interface AssetStream {
  body: Readable;
  contentLength?: number;
  contentType?: string;
  /** Range 请求时的 `bytes start-end/total` */
  contentRange?: string;
  status: 200 | 206;
}

/**
 * 从 BlobStore 取一个对象，透传 Range。
 * 未启用、未上传或取失败一律返回 null，由调用方回落本地文件。
 */
export async function getAsset(relPath: string, range?: string): Promise<AssetStream | null> {
  const bs = blobstore();
  if (!bs) return null;
  const entry = manifest()?.files[relPath];
  const key = entry?.key ?? objectKey(relPath);
  try {
    const r = await bs.client.send(
      new GetObjectCommand({ Bucket: bs.cfg.bucket, Key: key, Range: range }),
    );
    if (!r.Body) return null;
    return {
      body: r.Body as Readable,
      contentLength: r.ContentLength,
      contentType: r.ContentType ?? entry?.contentType,
      contentRange: r.ContentRange,
      status: r.ContentRange ? 206 : 200,
    };
  } catch {
    return null; // 回落本地
  }
}

// ─────────────────────────── 上传 ───────────────────────────

export const MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
};

/** 对象是否已存在（用于跳过重复上传） */
export async function objectExists(key: string): Promise<boolean> {
  const bs = blobstore();
  if (!bs) return false;
  try {
    await bs.client.send(new HeadObjectCommand({ Bucket: bs.cfg.bucket, Key: key }));
    return true;
  } catch {
    return false;
  }
}

/** 上传单个本地文件；返回对象 key */
export async function putFile(absPath: string, key: string, contentType: string): Promise<string> {
  const bs = blobstore();
  if (!bs) throw new Error("BlobStore 未配置（缺 BS_ENDPOINT / BS_BUCKET）");
  await bs.client.send(
    new PutObjectCommand({
      Bucket: bs.cfg.bucket,
      Key: key,
      Body: createReadStream(absPath),
      ContentType: contentType,
      ContentLength: (await import("node:fs")).statSync(absPath).size,
    }),
  );
  return key;
}

export { MANIFEST_PATH };
