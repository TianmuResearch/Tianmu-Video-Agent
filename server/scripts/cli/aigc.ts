import { localize, requestLanguage } from "../../src/language.js";
/**
 * aigc_cli —— 把「搜商品 / 生图 / 生视频 / 跑工作流」做成命令行，给**别的 agent**（如 Claude Code）驱动。
 *
 * ```bash
 * A=server/scripts/cli/aigc.ts
 * npx tsx $A search   --q "泡椒凤爪" --limit 8
 * npx tsx $A image    --prompt "微距：一勺辣椒油淋在白米饭上，油光扩散" --size 1080x1920
 * npx tsx $A video    --prompt "缓慢推近，油光扩散" --first-frame data/tenants/default/media/x.png --duration 2
 * npx tsx $A workflow --spec my-spec.json
 * ```
 *
 * ## 为什么要有它
 *
 * 这三件事本来只能通过「跟智能体聊天」触发：pi 的工具注册表和 systemPrompt 都是建 session
 * 时定型的，外部程序想做一张图得先开会话、发消息、解 SSE。而 provider 层其实是**纯函数**
 * （`createImageProvider().generate(...)`），不需要 server、不需要 session。这个 CLI 就是
 * 把那一层直接暴露出来，让别的 agent 用 shell 驱动。
 *
 * ## 给 agent 用的两条约定（重要）
 *
 * 1. **stdout 只有一个 JSON 对象**，就是结果。进度、日志、报错说明全部走 stderr。
 *    这样调用方 `... 2>/dev/null | jq` 就能直接取值，不必从人类可读的日志里抠。
 * 2. **出错也在 stdout 给 JSON**（`{"ok":false,"error":"…"}`），同时退出码非 0。
 *    只靠退出码的话，调用方拿不到原因；只靠 stderr 的话，得解析自由文本。
 *
 * ## 素材引用怎么写
 *
 * `--first-frame` / `--ref` / `--audio` 三种都认：
 * - 本地路径（相对仓库根或绝对）→ 读出来转 data URI
 * - `http(s)://…` → 原样传给 provider
 * - `/media/xxx` → 按租户 media 目录解析成本地文件再转 data URI
 *
 * provider 只认 data URI 和公网 URL，本地路径它读不到——这层转换必须在这里做。
 */
import "../../src/env.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { REPO_ROOT, tenantPaths } from "../../src/paths.js";
import { createImageProvider, createVideoProvider } from "../../src/providers/index.js";
import { searchProducts } from "../../src/tools/shoppingSearch.js";
import { executeWorkflow, type WorkflowSpec } from "../../src/workflow/engine.js";

/* ────────────────────────── 参数解析 ────────────────────────── */

type Flags = Record<string, string | boolean | string[]>;

/** `--k v` / `--k=v` / `--flag`；同名多次出现收成数组（`--ref-frame` 要用） */
function parseFlags(argv: string[]): Flags {
  const out: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    const key = (eq > 0 ? a.slice(2, eq) : a.slice(2)).trim();
    let val: string | boolean;
    if (eq > 0) val = a.slice(eq + 1);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) val = argv[++i];
    else val = true;
    const prev = out[key];
    if (prev === undefined) out[key] = val;
    else if (Array.isArray(prev)) prev.push(String(val));
    else out[key] = [String(prev), String(val)];
  }
  return out;
}

const str = (f: Flags, k: string, d = ""): string => {
  const v = f[k];
  return typeof v === "string" ? v : Array.isArray(v) ? v[0] : d;
};
const num = (f: Flags, k: string, d: number): number => {
  const v = Number(str(f, k, ""));
  return Number.isFinite(v) ? v : d;
};
const bool = (f: Flags, k: string): boolean => f[k] === true || str(f, k, "") === "true";
const list = (f: Flags, k: string): string[] => {
  const v = f[k];
  return Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
};

/* ────────────────────────── 输出约定 ────────────────────────── */

/**
 * **把 stdout 劫走，改道 stderr。**
 *
 * 「stdout 只有一个 JSON」这条约定光靠自己不往 stdout 写是守不住的：购物工具链的
 * 日志器就往 stdout 吐结构化日志（`{"time":…,"msg":"product search start",…}`），
 * 一次 search 混进来三行，调用方 `| jq` 直接报 `Extra data`。
 * 而那些日志来自依赖内部，改不了也不该改（它们在 server 里是有用的）。
 *
 * 所以这里保存真正的 stdout 句柄、把 `process.stdout.write` 换成写 stderr，
 * 只有 done()/fail() 用原句柄输出结果。这样无论哪个依赖往 stdout 写什么，
 * 约定都成立——不必逐个去猜谁会打日志。
 */
const realStdout = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: unknown, ...rest: unknown[]) =>
  (process.stderr.write as (...a: unknown[]) => boolean)(chunk, ...rest)) as typeof process.stdout.write;

/** 进度走 stderr */
const log = (m: string) => process.stderr.write(`${m}\n`);

function emit(obj: Record<string, unknown>, code: number): never {
  realStdout(`${JSON.stringify(obj, null, 2)}\n`);
  process.exit(code);
}

function done(obj: Record<string, unknown>): never {
  emit({ ok: true, ...obj }, 0);
}

function fail(msg: string, extra?: Record<string, unknown>): never {
  emit({ ok: false, error: msg, ...extra }, 1);
}

/* ────────────────────────── 素材引用 ────────────────────────── */

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif",
  mp4: "video/mp4", wav: "audio/wav", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac",
};

/**
 * 把一个素材引用变成 provider 认得的东西。
 * ⚠️ 上限 12MB 与服务端 /api/chat 的 MAX_IMAGE_CHARS 同量级：再大 base64 塞进 JSON
 * 请求体，网关和模型服务都可能直接断连，而报错信息通常看不出是体积问题。
 */
function toRef(raw: string, mediaDir: string): string {
  const v = raw.trim();
  if (!v) return "";
  if (/^data:/.test(v) || /^https?:\/\//i.test(v)) return v;
  const p = v.startsWith("/media/")
    ? join(mediaDir, v.slice("/media/".length))
    : isAbsolute(v)
      ? v
      : resolve(REPO_ROOT, v);
  if (!existsSync(p)) fail(localize(`Asset not found: ${v} (resolved to ${p})`, `素材不存在：${v}（解析成 ${p}）`));
  const size = statSync(p).size;
  if (size > 12 * 1024 * 1024) fail(localize(`Asset exceeds 12 MB: ${basename(p)} (${(size / 1e6).toFixed(1)} MB)`, `素材过大：${basename(p)} ${(size / 1e6).toFixed(1)}MB > 12MB`));
  const ext = (p.split(".").pop() || "").toLowerCase();
  const mime = MIME[ext];
  if (!mime) fail(localize(`Unknown asset type .${ext}: ${v}`, `不认识的素材类型 .${ext}：${v}`));
  return `data:${mime};base64,${readFileSync(p).toString("base64")}`;
}

/* ────────────────────────── 命令 ────────────────────────── */

function help(): string {
  return localize(`TianMu Video Agent CLI

Usage: npm -w server run cli -- <command> [options]
Workspace options: --tenant <id> (default: default), --out-dir <path> (default: workspace media directory).
Results are JSON on stdout. Progress and diagnostics go to stderr. Errors return a nonzero exit code.
Set TIANMU_LANGUAGE=zh for Chinese output.

search    --q <keywords> [--limit <count>] (default: 12)
image     --prompt <text> [--ref <image>] [--size <WxH>] [--seed <n>] (default: 1080x1920)
video     --prompt <text> [--first-frame <image>] [--audio <audio>] [--ref-frame <index>=<asset>]
          [--duration <seconds>] [--ratio <9:16|16:9|1:1>] [--backend <key>] [--no-audio] [--seed <n>]
          Repeat --ref-frame for multiple indexed frames. The default duration is two seconds and the default
          ratio is 9:16. Audio-driven backends infer duration from the supplied audio track.
workflow  --spec <workflow.json> [--reuse <outputs.json>] [--backend <key>]
          Use {"nodeId":"/media/file"} entries in --reuse to pin unchanged node outputs.

Image and audio references accept local paths, HTTP(S) URLs, and workspace /media/ paths.
`, `aigc_cli —— 搜商品 / 生图 / 生视频 / 跑工作流

用法：npx tsx server/scripts/cli/aigc.ts <命令> [参数]
公共参数：--tenant <租户，默认 default>   --out-dir <产物目录，默认该租户的 media/>
stdout 只有一个 JSON（结果），进度与日志走 stderr。出错时 stdout 也是 JSON 且退出码非 0。

search    搜商品
  --q <关键词>            必填
  --limit <n>             默认 12

image     文生图 / 图生图
  --prompt <文本>         必填
  --ref <素材>            参考图（图生图）；本地路径 / http(s) / /media/xxx 都认
  --size <WxH>            默认 1080x1920
  --seed <n>

video     生视频（默认后端由智能体配置或 TIANMU_VIDEO_BACKEND 决定）
  --prompt <文本>         必填
  --first-frame <素材>    首帧图
  --audio <素材>          驱动音频（音驱后端用，传了就按音频长度定时长）
  --ref-frame <i=素材>    多参考帧，可重复：--ref-frame 0=a.png --ref-frame 24=b.png
  --duration <秒>         默认 2（没传 --audio 时才生效）
  --ratio <9:16|16:9|1:1> 默认 9:16
  --backend <键>          覆盖后端，如 tianmu-video / ltx / seedance
  --no-audio              让模型不自带音频（部分后端支持）
  --seed <n>

workflow  跑一份 workflow spec（gen_image/gen_video/tts/trim_audio/concat/assemble 的 DAG）
  --spec <file.json>      必填
  --reuse <file.json>     局部重生：{nodeId: "/media/xxx"}，pin 住的节点跳过不跑
  --backend <键>          覆盖视频后端
`);
}

async function cmdSearch(f: Flags): Promise<never> {
  const q = str(f, "q") || str(f, "keyword");
  if (!q) fail(localize("Missing --q", "缺 --q"));
  const limit = num(f, "limit", 12);
  log(`[search] "${q}" limit=${limit}`);
  const items = await searchProducts(q, limit, { sessionId: `cli-${randomUUID().slice(0, 8)}` });
  done({ count: items.length, keyword: q, products: items });
}

async function cmdImage(f: Flags, mediaDir: string): Promise<never> {
  const prompt = str(f, "prompt");
  if (!prompt) fail(localize("Missing --prompt", "缺 --prompt"));
  const provider = createImageProvider(str(f, "provider") || undefined);
  const ref = str(f, "ref") || str(f, "reference");
  log(`[image] provider=${provider.name} size=${str(f, "size", "1080x1920")}${ref ? localize(" image-to-image", " 图生图") : ""}`);
  const r = await provider.generate({
    prompt,
    size: str(f, "size", "1080x1920"),
    ...(f.seed !== undefined ? { seed: num(f, "seed", 0) } : {}),
    ...(ref ? { referenceImageUrl: toRef(ref, mediaDir) } : {}),
    mediaDir,
    onProgress: (p) => log(`  ${p.status}${p.message ? ` ${p.message}` : ""}`),
  });
  done({ file: join(mediaDir, r.fileName), fileName: r.fileName, mediaUrl: `/media/${r.fileName}`, meta: r.meta ?? {} });
}

async function cmdVideo(f: Flags, mediaDir: string): Promise<never> {
  const prompt = str(f, "prompt");
  if (!prompt) fail(localize("Missing --prompt", "缺 --prompt"));
  const provider = createVideoProvider(str(f, "backend") || undefined);
  const audio = str(f, "audio");
  // `--ref-frame 24=b.png`：等号左边是帧位置。写错格式不静默忽略——多参考帧本来就不好查，
  // 悄悄少一帧只会表现为「一致性没生效」，看不出是参数丢了。
  const refFrames = list(f, "ref-frame").map((s) => {
    const i = s.indexOf("=");
    if (i <= 0) fail(localize(`Expected --ref-frame <index>=<asset>, got ${s}`, `--ref-frame 格式应为 <帧号>=<素材>，收到：${s}`));
    const frameIndex = Number(s.slice(0, i));
    if (!Number.isInteger(frameIndex) || frameIndex < 0) fail(localize(`Invalid frame index: ${s}`, `--ref-frame 的帧号不合法：${s}`));
    return { frameIndex, url: toRef(s.slice(i + 1), mediaDir) };
  });
  log(
    `[video] backend=${provider.name} ${audio ? localize("audio-driven (duration follows the audio)", "音驱（时长按音频推导）") : `duration=${num(f, "duration", 2)}s`}` +
      `${refFrames.length ? localize(` reference frames: ${refFrames.length}`, ` 参考帧×${refFrames.length}`) : ""}`,
  );
  const r = await provider.generate({
    prompt,
    ratio: str(f, "ratio", "9:16"),
    ...(audio ? {} : { durationSec: num(f, "duration", 2) }),
    ...(f.seed !== undefined ? { seed: num(f, "seed", 0) } : {}),
    ...(str(f, "first-frame") ? { firstFrameUrl: toRef(str(f, "first-frame"), mediaDir) } : {}),
    ...(audio ? { audioUrl: toRef(audio, mediaDir) } : {}),
    ...(refFrames.length ? { referenceFrames: refFrames } : {}),
    ...(bool(f, "no-audio") ? { generateAudio: false } : {}),
    mediaDir,
    onProgress: (p) => log(`  ${p.status}${p.percent != null ? ` ${p.percent}%` : ""}${p.message ? ` ${p.message}` : ""}`),
  });
  done({ file: join(mediaDir, r.fileName), fileName: r.fileName, mediaUrl: `/media/${r.fileName}`, meta: r.meta ?? {} });
}

async function cmdWorkflow(f: Flags, mediaDir: string, tenantId: string): Promise<never> {
  const specPath = str(f, "spec");
  if (!specPath) fail(localize("Missing --spec", "缺 --spec"));
  const p = isAbsolute(specPath) ? specPath : resolve(REPO_ROOT, specPath);
  if (!existsSync(p)) fail(localize(`Spec file not found: ${specPath}`, `spec 不存在：${specPath}`));
  let spec: WorkflowSpec;
  try {
    spec = JSON.parse(readFileSync(p, "utf-8")) as WorkflowSpec;
  } catch (e) {
    fail(localize(`Invalid spec JSON: ${(e as Error).message}`, `spec 不是合法 JSON：${(e as Error).message}`));
  }
  let reuse: Record<string, string> | undefined;
  const reusePath = str(f, "reuse");
  if (reusePath) {
    const rp = isAbsolute(reusePath) ? reusePath : resolve(REPO_ROOT, reusePath);
    if (!existsSync(rp)) fail(localize(`Reuse file not found: ${reusePath}`, `reuse 不存在：${reusePath}`));
    reuse = JSON.parse(readFileSync(rp, "utf-8")) as Record<string, string>;
    log(localize(`[workflow] reusing ${Object.keys(reuse).length} node outputs`, `[workflow] pin 住 ${Object.keys(reuse).length} 个节点，只跑其余的`));
  }
  const r = await executeWorkflow(
    spec,
    { tenantId, ...(str(f, "backend") ? { videoBackend: str(f, "backend") } : {}) },
    {
      mediaDir,
      ...(reuse ? { reuse } : {}),
      onInit: (i) => log(localize(`[workflow] ${i.nodes.length} nodes`, `[workflow] ${i.nodes.length} 个节点`)),
      // 逐节点报到 stderr：一条工作流跑几分钟，没有进度的话调用方只能干等
      onProgress: (p) =>
        log(`  [${p.completed}/${p.total}] ${p.nodeId}(${p.nodeType}) ${p.status} ${p.message}`),
    },
  );
  done({ ...r });
}

/* ────────────────────────── 入口 ────────────────────────── */

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    process.stderr.write(help());
    process.exit(cmd ? 0 : 1);
  }
  const f = parseFlags(rest);
  const tenantId = str(f, "tenant", "default");
  // 默认落到该租户的 media/：这样产物在网页里 /media/xxx 直接能看，不用另外拷
  const mediaDir = str(f, "out-dir") ? resolve(REPO_ROOT, str(f, "out-dir")) : tenantPaths(tenantId).media;

  switch (cmd) {
    case "search":
      await cmdSearch(f);
      break;
    case "image":
      await cmdImage(f, mediaDir);
      break;
    case "video":
      await cmdVideo(f, mediaDir);
      break;
    case "workflow":
      await cmdWorkflow(f, mediaDir, tenantId);
      break;
    default:
      process.stderr.write(localize(`Unknown command: ${cmd}\n\n${help()}`, `未知命令：${cmd}\n\n${help()}`));
      process.exit(1);
  }
}

requestLanguage.run(process.env.TIANMU_LANGUAGE === "zh" ? "zh" : "en", main).catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  // 堆栈给 stderr（排查用），结构化错误给 stdout（调用方用）
  if (e instanceof Error && e.stack) log(e.stack);
  fail(msg);
});
