/**
 * 把一条**本机分享**提升为**仓库精选**：`data/shares/<token>.json` → `.pi/shares/<token>.json`。
 *
 * 用途：本地聊出一条好轨迹，想让别人也能打开那个链接。提上来再 git 提交即可——
 * 服务端读分享时会回落到这个目录（见 src/share.ts 的 CURATED_SHARES_DIR），
 * 所以 clone 到任何机器、部署到任何 TIANMU_DATA_DIR，同一个链接都打得开。
 *
 * ```bash
 * npm -w server run share:keep -- <token 或分享链接>       # 提一条
 * npm -w server run share:keep -- --list                   # 看已精选哪些
 * ```
 *
 * ## 为什么要有阈值和媒体检查，而不是无脑复制
 *
 * 分享文件是**整条轨迹的快照**，中位数 200KB、最大见过 638KB。一条条随手提，
 * 仓库很快就变成轨迹仓库——这正是 CLAUDE.md 里「轨迹一律不进 git」要挡的事。
 * 所以超过 SIZE_WARN 会提示、超过 SIZE_HARD 直接拒绝（`--force` 可越过，但你得知道自己在干嘛）。
 *
 * 媒体是另一个坑：分享页的图片/视频走 `/share-api/<token>/media/*`，落在
 * `data/tenants/<tenantId>/media` 下，**不在这个 json 里**。带媒体的轨迹提上来，
 * 在别人机器上文字全在、图全裂，而且不会有任何报错。所以这里扫一遍并**当场说清楚**。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CURATED_SHARES_DIR } from "../../src/share.js";
import { dataDir } from "../../src/paths.js";

const TOKEN = /^[a-f0-9]{32}$/;
/** 超过就提示：一条 300KB 的轨迹已经比本仓库任何一个源文件都大 */
const SIZE_WARN = 300 * 1024;
/** 超过就拒绝：再大就该考虑贴要点而不是整条轨迹了 */
const SIZE_HARD = 1024 * 1024;

const INDEX = join(CURATED_SHARES_DIR, "index.md");

interface Rec {
  token: string;
  tenantId: string;
  sessionId: string;
  title: string;
  agentLabel: string;
  createdAt: number;
  turns: unknown[];
}

/** 从 token 或整条分享链接里取 token（链接形如 http://host/#/s/<token>） */
function parseToken(arg: string): string | null {
  const m = arg.match(/[a-f0-9]{32}/);
  return m && TOKEN.test(m[0]) ? m[0] : null;
}

function fmtKB(n: number): string {
  return n < 1024 * 1024 ? `${(n / 1024).toFixed(0)}KB` : `${(n / 1024 / 1024).toFixed(1)}MB`;
}

function listCurated(): void {
  if (!existsSync(CURATED_SHARES_DIR)) return console.log("还没有精选分享。");
  const files = readdirSync(CURATED_SHARES_DIR).filter((f) => /^[a-f0-9]{32}\.json$/.test(f));
  // 顺手重建索引：撤掉一条精选是直接 `rm` 那个 json，没有任何钩子会更新 index.md，
  // 于是索引里留下一行点开就 404 的幽灵。索引是纯派生数据，重建是幂等的，这里做掉最省事。
  writeIndex();
  if (!files.length) return console.log("还没有精选分享。");
  console.log(`已精选 ${files.length} 条（在 .pi/shares/）：\n`);
  for (const f of files) {
    const p = join(CURATED_SHARES_DIR, f);
    try {
      const r = JSON.parse(readFileSync(p, "utf8")) as Rec;
      const d = new Date(r.createdAt).toISOString().slice(0, 10);
      console.log(`  ${r.token}  ${d}  ${fmtKB(statSync(p).size).padStart(6)}  ${r.turns.length} 轮  ${r.title}`);
    } catch {
      console.log(`  ${f}  ⚠️ 解析失败`);
    }
  }
}

/** 重建 index.md：token 是不可读的，没有这份索引就没人知道仓库里存了些什么 */
function writeIndex(): void {
  const files = readdirSync(CURATED_SHARES_DIR).filter((f) => /^[a-f0-9]{32}\.json$/.test(f));
  const rows: string[] = [];
  for (const f of files) {
    try {
      const r = JSON.parse(readFileSync(join(CURATED_SHARES_DIR, f), "utf8")) as Rec;
      // 标题里常带 [单轮] 这类方括号，直接塞进 `[...](...)` 会把链接语法撑破；
      // 竖线同理会把表格切出多余一列。两者都换成全角，视觉几乎无差别
      const safe = r.title.replace(/\|/g, "丨").replace(/\[/g, "［").replace(/\]/g, "］");
      rows.push(
        `| [${safe}](#/s/${r.token}) | ${r.agentLabel || "—"} | ${r.turns.length} | ` +
          `${new Date(r.createdAt).toISOString().slice(0, 10)} | \`${r.token}\` |`,
      );
    } catch {
      /* 坏文件不进索引，listCurated 会报出来 */
    }
  }
  writeFileSync(
    INDEX,
    [
      "# 精选对话轨迹",
      "",
      "跟着仓库走的分享快照。用 `npm -w server run share:keep -- <token>` 从本机 `data/shares/` 提上来；",
      "服务端读分享时会回落到这个目录，所以 clone 到任何机器、部署到任何 `TIANMU_DATA_DIR`，链接都打得开。",
      "",
      "打开方式：把下面的 `#/s/<token>` 接在你的站点地址后面，如 `http://localhost:5173/#/s/<token>`。",
      "",
      "| 标题 | 智能体 | 轮数 | 分享于 | token |",
      "|---|---|---:|---|---|",
      ...rows.sort(),
      "",
    ].join("\n"),
    "utf8",
  );
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.includes("--list")) return listCurated();

  const force = args.includes("--force");
  const raw = args.find((a) => !a.startsWith("--"));
  if (!raw) {
    console.error("用法：npm -w server run share:keep -- <token 或分享链接> [--force]");
    console.error("      npm -w server run share:keep -- --list");
    process.exit(1);
  }
  const token = parseToken(raw);
  if (!token) {
    console.error(`取不出 token：${raw}\n应是 32 位十六进制，或含它的分享链接。`);
    process.exit(1);
  }

  const src = join(dataDir(), "shares", `${token}.json`);
  if (!existsSync(src)) {
    console.error(`本机没有这条分享：${src}\n先在页面上分享一次，再把链接贴进来。`);
    process.exit(1);
  }

  const size = statSync(src).size;
  let rec: Rec;
  try {
    rec = JSON.parse(readFileSync(src, "utf8")) as Rec;
  } catch (e) {
    console.error(`分享文件解析失败：${(e as Error).message}`);
    process.exit(1);
  }

  if (size > SIZE_HARD && !force) {
    console.error(`❌ 这条 ${fmtKB(size)}，超过 ${fmtKB(SIZE_HARD)} 上限。`);
    console.error("   整条轨迹进 git 的代价是永久的（git 存全量历史，删掉也还在）。");
    console.error("   确定要收就加 --force。");
    process.exit(1);
  }

  // 媒体检查：图片/视频不在 json 里，只提 json 会在别人机器上静默裂图
  const body = readFileSync(src, "utf8");
  const media = [...new Set(body.match(/\/media\/[A-Za-z0-9_./-]+/g) ?? [])];

  mkdirSync(CURATED_SHARES_DIR, { recursive: true });
  const dst = join(CURATED_SHARES_DIR, `${token}.json`);
  const existed = existsSync(dst);
  copyFileSync(src, dst);
  writeIndex();

  console.log(`${existed ? "已更新" : "已精选"}：${rec.title}`);
  console.log(`  ${rec.turns.length} 轮 · ${fmtKB(size)} · 来源租户 ${rec.tenantId}`);
  console.log(`  → .pi/shares/${token}.json（索引已重建：.pi/shares/index.md）`);
  if (size > SIZE_WARN) {
    console.log(`  ⚠️ ${fmtKB(size)} 偏大。仓库约定是「轨迹不进 git」，精选请克制。`);
  }
  if (media.length) {
    console.log(`  ⚠️ 这条引用了 ${media.length} 个媒体文件，它们在 data/tenants/${rec.tenantId}/media 下，`);
    console.log("     **没有**跟着进来。别人打开会文字齐全、图片全裂，且不会报错。");
    console.log("     要么换一条不带媒体的，要么把这些文件另行处理：");
    for (const m of media.slice(0, 5)) console.log(`       ${m}`);
    if (media.length > 5) console.log(`       …还有 ${media.length - 5} 个`);
  }
  console.log("\n别忘了提交：git add .pi/shares && git commit");
}

main();
