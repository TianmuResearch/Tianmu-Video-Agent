/**
 * 素材引用解析（generate_image / generate_video 共用）。
 * 把「引用」归一成 provider 可用地址：
 *  - 本地 /media 文件 → 读成 data URI；
 *  - https / data URI → 原样返回。
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";

export const MIME: Record<string, string> = {
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
};

export function resolveMediaRef(ref: string | undefined, mediaDir: string): string | undefined {
  if (!ref) return undefined;
  if (ref.startsWith("data:") || /^https?:\/\//i.test(ref)) return ref;
  // 取 basename，对任意前缀健壮（/media/xxx、media/t/<t>/xxx、裸文件名都归一到 mediaDir 下同名文件）。
  // 生成/下载文件均为扁平唯一命名（gen_*/dl_*/compose_* 等），basename 足够。
  const name = basename(ref.replace(/^\/+/, ""));
  const filePath = join(mediaDir, name);
  if (!existsSync(filePath)) return undefined;
  const mime = MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";
  return `data:${mime};base64,${readFileSync(filePath).toString("base64")}`;
}
