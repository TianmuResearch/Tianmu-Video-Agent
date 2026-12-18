/**
 * 把本地媒体上传到 BlobStore，并写一份清单供服务端判断资源存在性。
 *
 *   npm -w server run blobstore:upload           # 上传（已存在的对象跳过）
 *   npm -w server run blobstore:upload -- --dry  # 只列清单不上传
 *   npm -w server run blobstore:upload -- --force # 已存在也重传
 *
 * 需要先在 .env 配好：BS_ENDPOINT / BS_BUCKET / BS_REGION / BS_ACCESS_KEY / BS_SECRET_KEY
 * （匿名可写的桶可以不填 AK/SK）
 *
 * 三组素材，key 前缀区分用途：
 *   skillhub/…  剧本库在用的样片、封面、分镜参照图  ← app 运行时会读
 *   raw/…       剧本库原片（未压缩工作素材）
 *   demo/…      复刻 demo 的原片与复刻成片对照
 */
import "../../src/env.js";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { REPO_ROOT } from "../../src/paths.js";
import {
  MANIFEST_PATH,
  MIME_BY_EXT,
  type BlobManifest,
  blobstore,
  objectExists,
  objectKey,
  putFile,
} from "../../src/blobstore.js";

const DRY = process.argv.includes("--dry");
const FORCE = process.argv.includes("--force");

const MEDIA_EXT = new Set(Object.keys(MIME_BY_EXT));

/** 递归收集媒体文件，返回相对仓库根的路径 */
function collect(dirAbs: string, out: string[] = []): string[] {
  if (!existsSync(dirAbs)) return out;
  for (const e of readdirSync(dirAbs, { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue; // 跳过 .DS_Store 之类
    const abs = join(dirAbs, e.name);
    if (e.isDirectory()) collect(abs, out);
    else if (MEDIA_EXT.has(extname(e.name).toLowerCase())) out.push(relative(REPO_ROOT, abs));
  }
  return out;
}

/**
 * 本地相对路径 → 对象 key 的相对部分。
 * 刻意重写前缀：`.pi/skillhub/x` → `skillhub/x`，中文目录名 `剧本库/` → `raw/`，
 * 让对象存储里的层级和用途对得上，也避免 key 里出现 `.pi` 这种隐藏目录语义。
 */
function keyPathFor(rel: string): string {
  const p = rel.split(/[\\/]/).join("/");
  if (p.startsWith(".pi/skillhub/")) return `skillhub/${p.slice(".pi/skillhub/".length)}`;
  if (p.startsWith("剧本库/")) return `raw/${p.slice("剧本库/".length)}`;
  if (p.startsWith("复刻demo/")) return `demo/${p.slice("复刻demo/".length)}`;
  return p;
}

function human(n: number): string {
  return n < 1024 * 1024 ? `${(n / 1024).toFixed(0)}KB` : `${(n / 1048576).toFixed(1)}MB`;
}

async function main() {
  const bs = blobstore();
  if (!bs && !DRY) {
    console.error(
      "✗ BlobStore 未配置。请在 .env 补齐：\n" +
        "    BS_ENDPOINT=https://<S3 兼容服务地址>\n" +
        "    BS_BUCKET=<bucket>\n" +
        "    BS_PREFIX=video-assets\n" +
        "    BS_REGION=<region>\n" +
        "    BS_ACCESS_KEY=<accessKey>\n" +
        "    BS_SECRET_KEY=<secretKey>\n" +
        "  想先看要传什么，加 --dry",
    );
    process.exit(1);
  }

  const files = [
    ...collect(join(REPO_ROOT, ".pi", "skillhub")),
    ...collect(join(REPO_ROOT, "剧本库")),
    ...collect(join(REPO_ROOT, "复刻demo")),
  ];

  const groups = { skillhub: 0, raw: 0, demo: 0 } as Record<string, number>;
  let totalBytes = 0;
  for (const rel of files) {
    groups[keyPathFor(rel).split("/")[0]] ??= 0;
    groups[keyPathFor(rel).split("/")[0]]++;
    totalBytes += statSync(join(REPO_ROOT, rel)).size;
  }
  console.log(
    `待处理 ${files.length} 个文件 / ${human(totalBytes)}　` +
      Object.entries(groups).map(([k, v]) => `${k}:${v}`).join(" · "),
  );
  if (bs) {
    console.log(`目标 ${bs.cfg.bucket}/${bs.cfg.prefix}/　endpoint=${bs.cfg.endpoint}`);
  }
  console.log("");

  const out: BlobManifest = {
    bucket: bs?.cfg.bucket ?? "<bucket>",
    prefix: bs?.cfg.prefix ?? "video-assets",
    uploadedAt: new Date().toISOString(),
    files: {},
  };

  let done = 0, skipped = 0, failed = 0;
  for (const rel of files) {
    const abs = join(REPO_ROOT, rel);
    const key = objectKey(keyPathFor(rel));
    const size = statSync(abs).size;
    const contentType = MIME_BY_EXT[extname(rel).toLowerCase()] ?? "application/octet-stream";
    out.files[rel.split(/[\\/]/).join("/")] = { key, size, contentType };

    if (DRY) {
      console.log(`  [dry] ${human(size).padStart(7)}  ${key}`);
      continue;
    }
    try {
      if (!FORCE && (await objectExists(key))) {
        skipped++;
        console.log(`  跳过  ${human(size).padStart(7)}  ${key}`);
        continue;
      }
      await putFile(abs, key, contentType);
      done++;
      console.log(`  ✓     ${human(size).padStart(7)}  ${key}`);
    } catch (e) {
      failed++;
      console.error(`  ✗     ${key}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // --dry 不写清单：清单的语义是「这些文件已在对象存储里」，服务端据此判断资源存在性。
  // 试跑就写的话，本地文件一旦删除，接口会声称资源存在却取不到，变成 404。
  if (DRY) {
    console.log(`\n[dry] 未上传、未写清单。去掉 --dry 才会真正执行。`);
    return;
  }
  mkdirSync(join(REPO_ROOT, ".pi"), { recursive: true });
  writeFileSync(MANIFEST_PATH, JSON.stringify(out, null, 2), "utf8");
  console.log(
    `\n清单已写入 ${relative(REPO_ROOT, MANIFEST_PATH)}（${Object.keys(out.files).length} 条）`,
  );
  console.log(`上传 ${done} · 跳过 ${skipped} · 失败 ${failed}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
