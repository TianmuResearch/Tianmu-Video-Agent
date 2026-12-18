import { localizedFile, inEnglish } from "./language.js";
/**
 * 剧本库 —— 面向商家的「某类商品的最佳创作剧本」目录。
 *
 * 剧本在磁盘上仍然是技能（`.pi/skillhub/<name>/SKILL.md`），复用 skillhub 的存储与预览；
 * 区别只在**加载路径**：
 *   - 能力技能（video-generation 等）走 pi 的技能机制，description 进 system prompt 供模型自选；
 *   - 剧本一律 `disable-model-invocation: true` 退出自动候选，命中后由服务端把 **SKILL.md 全文**
 *     注入当轮 prompt（见 index.ts 的 /api/chat 与 tools/pickScriptTool.ts）。
 *
 * 这么分是被容量逼的：剧本要按一级类目铺满（60+ 类目 × 多套结构变体 ≈ 150–200 条），
 * 全塞 description 进 system prompt 是每轮都付的固定开销，而一次创作只用得上一条。
 * 全文注入反而更省，且模型拿到的是完整分镜表而非一句摘要，遵循度更高。
 *
 * 元数据挂在 SKILL.md 的 frontmatter 里（pi 的 loader 只读 name/description/
 * disable-model-invocation，其余键一律忽略，见 pi-agent-core/harness/skills.js），
 * 所以加这些字段对模型侧行为零影响。
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { REPO_ROOT, SKILLHUB_DIR, SYSTEM_REFERENCES_DIR, dataDir, tenantPaths } from "./paths.js";
import { assetExists } from "./blobstore.js";

/**
 * 媒体资源是否可用：本地有，或已上传到 BlobStore（查清单）。
 * 不能只用 existsSync——文件挪到对象存储后本地就没了，那样整库会被判成「待补样片」。
 */
const mediaExists = assetExists;

/** 技能名规则：与 pi 的 validateName 一致，顺带挡目录穿越 */
const SKILL_NAME = /^[a-z0-9-]+$/;

/** 样片文件名：允许中文与常见符号，但不许出现路径分隔符与 .. （防穿越） */
const SAMPLE_FILE = /^[^/\\]+\.mp4$/;

/** 出片路线：决定「拍摄成本」筛选项 */
export type Pipeline = "image-to-video" | "html-motion";

/**
 * 剧本档位：
 * - advanced：单次 generate_video 出片，适配强后端（seedance/kling/happyhorse）。
 * - budget：剧本正文里直接设计好工作流（逐拍生成交 execute_workflow），适配弱后端（tianmu-video/ltx）。
 */
export type Tier = "advanced" | "budget";

/** 视频后端 → 剧本档位：弱后端走 budget（工作流版剧本），其余走 advanced（单次出片剧本）。 */
export function tierForBackend(backend?: string): Tier {
  const b = (backend ?? "").toLowerCase();
  return b === "tianmu-video" || b === "tianmu_video" || b === "audio-driven" || b === "ltx" ? "budget" : "advanced";
}

/** 一拍：分镜时间轴的一段 */
export interface Beat {
  /** 原样保留的时间区间，如 "0-3"、"11.4-15" */
  at: string;
  name: string;
  /** 时长（秒），时间轴按它分配宽度 */
  span: number;
}

/** 一条参考样片。同一条剧本常有多种拍法，样片不止一条 */
export interface Sample {
  /** 文件名，位于剧本目录的 samples/ 下 */
  file: string;
  /** 展示标签，如「裤管靴 · 上脚走位」 */
  label: string;
  url: string;
  /** 有没有配套的分镜表（storyboards/<同名>.json） */
  hasStoryboard: boolean;
  /** 分镜表的手法列是否已标注（false = 只有自动跑出来的机械骨架） */
  storyboardAnnotated: boolean;
}

/**
 * 分镜头脚本拆解表的单个镜头。
 *
 * 列参照专业分镜表，对 AIGC 场景做了两处适配：
 * - `cast`/`wardrobe`/`props` 在这里是**首帧与 prompt 的画面要素**，不是实拍统筹项；
 * - `shootOrder` = 建议的生成顺序，同 scene 共用一套人物设定与首帧，连着生成保一致性。
 */
export interface Shot {
  no: number;
  /** 拍摄单元：同一 scene 的镜头应连着拍/连着生成 */
  scene?: string;
  shootOrder?: number | null;
  start: number;
  end: number;
  dur: number;
  mood?: string;
  location?: string;
  shotSize?: string;
  angle?: string;
  camera?: string;
  cast?: string;
  wardrobe?: string;
  props?: string;
  /** 画面动作 */
  action?: string;
  /** 台词 / 花字 */
  line?: string;
  speaker?: string;
  bgm?: string;
  /** 参照图，相对 storyboards/ */
  still?: string;
  /** 值得单独学习的手法点 */
  star?: boolean;
  note?: string;
}

export interface Storyboard {
  sample: string;
  meta: {
    duration: number;
    fps: number;
    width: number;
    height: number;
    shotCount: number;
    avgShot: number;
    /** 镜头边界是怎么定的，以及可信度——自动检测在同场景素材上会大量漏检 */
    cutMethod?: string;
  };
  annotated: boolean;
  scenes: { id: string; name: string; shootOrder?: number; note?: string }[];
  shots: Shot[];
  summary?: Record<string, string>;
}

export interface ScriptMeta {
  /** 技能目录名，同时是 scriptId */
  name: string;
  /** 商家可读标题（8–12 字）；缺省回落 name */
  title: string;
  /** 一句话结构概述 */
  summary: string;
  /** 给模型看的长描述（语义匹配的输入） */
  description: string;
  /** [一级类目, 二级类目] */
  category: string[];
  /** 平台一级类目 ID，对齐 search_products 的 categoryLevel1；待运营回填 */
  categoryIds: string[];
  tags: string[];
  /** 中文匹配词，用于按商品标题/用户描述打分 */
  keywords: string[];
  duration: number;
  ratio: string;
  pipeline: Pipeline;
  /** 档位：advanced（单次出片，强后端）/ budget（工作流版，弱后端）。默认 advanced。 */
  tier: Tier;
  beats: Beat[];
  /** 参考样片（0..n 条）：商家判断剧本的主要依据 */
  samples: Sample[];
  /** 卡片封面，取首条样片的一帧 */
  coverUrl?: string;
  /** 来源：库里的公共剧本 / 本租户沉淀的自建剧本 */
  origin: "hub" | "tenant";
  /** 全局使用次数 */
  used: number;
}

// ─────────────────────────── 类目树 ───────────────────────────

/**
 * 类目表的真源是 `.pi/references/category-tree.json`（运营可直接改，不用动代码）。
 * 里面刻意保留**没有剧本的类目**：对商家是诚实的预期，对运营是一张铺量看板。
 * id 目前是自建占位编号，等接入平台真实类目表后替换（见该文件的 _comment）。
 */
interface RawCategory {
  id: string;
  name: string;
  children?: { id: string; name: string }[];
}

const treeCache = new Map<string, RawCategory[]>();

function rawTree(): RawCategory[] {
  const file = localizedFile(SYSTEM_REFERENCES_DIR, "category-tree.json");
  const cached = treeCache.get(file);
  if (cached) return cached;
  try {
    const raw = JSON.parse(
      readFileSync(file, "utf8"),
    ) as { categories?: RawCategory[] };
    const categories = Array.isArray(raw.categories) ? raw.categories : [];
    treeCache.set(file, categories);
    return categories;
  } catch {
    return []; // 读不到就退化成「无类目导航」，不影响检索与匹配
  }
}

export interface CategoryNode {
  id: string;
  name: string;
  count: number;
  children: { id: string; name: string; count: number }[];
}

/** 类目树 + 每个节点下的剧本数（0 也返回，前端标灰当缺口看板） */
export function categoryTree(scripts: ScriptMeta[]): CategoryNode[] {
  const byName = new Map<string, number>();
  for (const s of scripts) {
    for (const c of s.category) byName.set(c, (byName.get(c) ?? 0) + 1);
  }
  return rawTree().map((g) => ({
    id: g.id,
    name: g.name,
    count: byName.get(g.name) ?? 0,
    children: (g.children ?? []).map((c) => ({
      id: c.id,
      name: c.name,
      count: byName.get(c.name) ?? 0,
    })),
  }));
}

// ─────────────────────────── 读取与解析 ───────────────────────────

interface RawFrontmatter {
  name?: unknown;
  description?: unknown;
  kind?: unknown;
  title?: unknown;
  summary?: unknown;
  category?: unknown;
  categoryIds?: unknown;
  tags?: unknown;
  keywords?: unknown;
  duration?: unknown;
  ratio?: unknown;
  pipeline?: unknown;
  tier?: unknown;
  beats?: unknown;
  samples?: unknown;
}

/** 拆 frontmatter 与正文；解析失败一律返回空 frontmatter（不让一条坏剧本弄挂整个库） */
function splitFrontmatter(text: string): { fm: RawFrontmatter; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { fm: {}, body: text };
  try {
    return { fm: (parseYaml(m[1]) ?? {}) as RawFrontmatter, body: text.slice(m[0].length) };
  } catch {
    return { fm: {}, body: text.slice(m[0].length) };
  }
}

const strArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/**
 * 样片以 frontmatter 声明为准、但**必须磁盘上真有这个文件**才算数。
 * 声明了却没落盘的会被丢掉——宁可少一条样片，也不要一个点开就 404 的播放器。
 */
function parseSamples(v: unknown, dirPath: string, name: string): Sample[] {
  if (!Array.isArray(v)) return [];
  const out: Sample[] = [];
  for (const s of v) {
    if (!s || typeof s !== "object") continue;
    const o = s as Record<string, unknown>;
    const file = typeof o.file === "string" ? o.file : "";
    if (!file || !SAMPLE_FILE.test(file)) continue;
    if (!mediaExists(join(dirPath, "samples", file))) continue;
    const sb = readStoryboardAt(dirPath, file);
    out.push({
      file,
      label: typeof o.label === "string" && o.label.trim() ? o.label.trim() : file,
      url: `/api/scripts/${name}/asset/samples/${encodeURIComponent(file)}`,
      hasStoryboard: !!sb,
      storyboardAnnotated: !!sb?.annotated,
    });
  }
  return out;
}

/** 样片文件名 → 同名分镜表路径（storyboards/<stem>.json） */
function storyboardPath(dirPath: string, sampleFile: string): string {
  return join(dirPath, "storyboards", `${sampleFile.replace(/\.mp4$/i, "")}.json`);
}

function readStoryboardAt(dirPath: string, sampleFile: string): Storyboard | null {
  const p = storyboardPath(dirPath, sampleFile);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as Storyboard;
  } catch {
    return null; // 单条坏了不影响整个库
  }
}

/**
 * 一条样片的分镜表。参照图 URL 就地补成可取的地址。
 * 找不到返回 null——大部分样片目前只有自动跑出的机械骨架，也有的干脆还没跑。
 */
export function getStoryboard(name: string, sampleFile: string, tenantId?: string): Storyboard | null {
  if (!SAMPLE_FILE.test(sampleFile)) return null;
  const found = resolveScriptDir(name, tenantId);
  if (!found) return null;
  const sb = readStoryboardAt(found.dir, sampleFile);
  if (!sb) return null;
  return {
    ...sb,
    shots: (sb.shots ?? []).map((s) => ({
      ...s,
      still: s.still
        ? `/api/scripts/${name}/asset/storyboards/${s.still.split("/").map(encodeURIComponent).join("/")}`
        : undefined,
    })),
  };
}

function parseBeats(v: unknown): Beat[] {
  if (!Array.isArray(v)) return [];
  const out: Beat[] = [];
  for (const b of v) {
    if (!b || typeof b !== "object") continue;
    const o = b as Record<string, unknown>;
    const at = typeof o.at === "string" ? o.at : "";
    const name = typeof o.name === "string" ? o.name : "";
    const span = typeof o.span === "number" && o.span > 0 ? o.span : 1;
    if (at && name) out.push({ at, name, span });
  }
  return out;
}

/** 剧本目录的候选位置：库里的公共剧本，或本租户沉淀的自建剧本 */
function scriptDirs(tenantId?: string): { dir: string; origin: "hub" | "tenant" }[] {
  const out: { dir: string; origin: "hub" | "tenant" }[] = [{ dir: SKILLHUB_DIR, origin: "hub" }];
  if (tenantId) out.push({ dir: tenantPaths(tenantId).skills, origin: "tenant" });
  return out;
}

/**
 * 判定来源。租户技能目录里既有**指向中心库的软链**（安装的公共剧本），
 * 也有**真实目录**（distill 沉淀的自建剧本）——只有后者才是「我的剧本」。
 * 不区分的话整个库都会被标成自建，「我的剧本」这个入口就废了。
 */
function originOf(parentDir: string, name: string, declared: "hub" | "tenant"): "hub" | "tenant" {
  if (declared === "hub") return "hub";
  try {
    return lstatSync(join(parentDir, name)).isSymbolicLink() ? "hub" : "tenant";
  } catch {
    return declared;
  }
}

/** 定位一条剧本的目录（租户自建优先，其次库里）；找不到返回 null */
function resolveScriptDir(name: string, tenantId?: string): { dir: string; origin: "hub" | "tenant" } | null {
  if (!SKILL_NAME.test(name)) return null;
  // 租户目录优先：自建剧本可以同名覆盖展示（库里的软链也在租户目录，指向同一份内容）
  for (const { dir, origin } of [...scriptDirs(tenantId)].reverse()) {
    if (existsSync(join(dir, name, "SKILL.md"))) {
      return { dir: join(dir, name), origin: originOf(dir, name, origin) };
    }
  }
  return null;
}

/** 英文译文仅用于剧本库展示和搜索，执行参数始终取自 SKILL.md。 */
function readScriptEntry(
  dirPath: string,
  name: string,
  origin: "hub" | "tenant",
  usage: UsageFile,
): { script: ScriptMeta; body: string } | null {
  const file = join(dirPath, "SKILL.md");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const { fm, body } = splitFrontmatter(text);
  // kind 是唯一判据：没标 kind: script 的一律当能力技能，不进剧本库。
  // 租户 distill 出来的老 custom-* 没有 kind，会落在这里——由 /api/scripts/adopt 补齐后才出现。
  if (fm.kind !== "script") return null;

  let preview = body;
  if (origin === "hub" && inEnglish()) {
    const path = join(SYSTEM_REFERENCES_DIR, "scripts", name + ".en.md");
    if (existsSync(path)) {
      const translated = splitFrontmatter(readFileSync(path, "utf8"));
      if (translated.fm.title && translated.body.trim()) {
        for (const key of ["title", "summary", "description", "category", "tags", "keywords"] as const) {
          fm[key] = translated.fm[key] ?? fm[key];
        }
        preview = translated.body;
      }
    }
  }

  const category = strArr(fm.category);
  const script: ScriptMeta = {
    name,
    title: typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : name,
    summary: typeof fm.summary === "string" ? fm.summary : "",
    description: typeof fm.description === "string" ? fm.description : "",
    category: category.length ? category : [inEnglish() ? "Uncategorized" : "未分类"],
    // 数字写法也接受：YAML 里 categoryIds: [1000] 和 ["1000"] 都该能用
    categoryIds: Array.isArray(fm.categoryIds)
      ? fm.categoryIds
          .filter((x): x is string | number => typeof x === "string" || typeof x === "number")
          .map(String)
      : [],
    tags: strArr(fm.tags),
    keywords: strArr(fm.keywords),
    duration: typeof fm.duration === "number" ? fm.duration : 15,
    ratio: typeof fm.ratio === "string" ? fm.ratio : "9:16",
    pipeline: fm.pipeline === "html-motion" ? "html-motion" : "image-to-video",
    tier: fm.tier === "budget" ? "budget" : "advanced",
    beats: parseBeats(fm.beats),
    samples: parseSamples(fm.samples, dirPath, name),
    coverUrl: mediaExists(join(dirPath, "cover.jpg")) ? `/api/scripts/${name}/asset/cover.jpg` : undefined,
    origin,
    used: usage.counts[name] ?? 0,
  };
  return { script, body: preview.trim() };
}

/**
 * 全部剧本（库里公共的 + 本租户自建的），按使用次数降序、其次标题。
 * 有样片的排前面——样片是商家判断剧本的主要依据，没样片的应该下沉，
 * 这也反过来推着我们把样片补齐。
 */
export function listScripts(tenantId?: string, tier?: Tier): ScriptMeta[] {
  const usage = readUsage();
  const seen = new Set<string>();
  const out: ScriptMeta[] = [];
  // 租户目录在后：同名时租户自建的覆盖库里的
  for (const { dir, origin } of scriptDirs(tenantId)) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith(".") || !SKILL_NAME.test(entry)) continue;
      const meta = readScriptEntry(join(dir, entry), entry, originOf(dir, entry, origin), usage)?.script;
      if (!meta) continue;
      if (seen.has(entry)) {
        const i = out.findIndex((s) => s.name === entry);
        if (i >= 0) out[i] = meta;
        continue;
      }
      seen.add(entry);
      out.push(meta);
    }
  }
  const filtered = tier ? out.filter((s) => s.tier === tier) : out;
  return filtered.sort(
    (a, b) =>
      Number(b.samples.length > 0) - Number(a.samples.length > 0) ||
      b.used - a.used ||
      a.title.localeCompare(b.title, inEnglish() ? "en" : "zh"),
  );
}

/** 一条剧本的元数据；不存在或不是剧本返回 null */
export function getScript(name: string, tenantId?: string): ScriptMeta | null {
  return getScriptPreview(name, tenantId)?.script ?? null;
}

export function getScriptPreview(name: string, tenantId?: string) {
  const found = resolveScriptDir(name, tenantId);
  if (!found) return null;
  return readScriptEntry(found.dir, name, found.origin, readUsage());
}

/**
 * 一条剧本的 SKILL.md 正文（去掉 frontmatter）——注入 prompt 用的就是它。
 * 给模型的是完整分镜表，不是 description 摘要。
 */
export function readScriptBody(name: string, tenantId?: string): string | null {
  const found = resolveScriptDir(name, tenantId);
  if (!found) return null;
  try {
    return splitFrontmatter(readFileSync(join(found.dir, "SKILL.md"), "utf8")).body.trim();
  } catch {
    return null;
  }
}

/**
 * 剧本目录下的静态资源绝对路径。只放行两种形态：
 *   cover.jpg              —— 卡片封面
 *   samples/<文件名>.mp4    —— 参考样片
 * 其余（含任何带 .. 或路径分隔符的写法）一律拒绝。
 */
export function scriptAssetPath(name: string, asset: string, tenantId?: string): string | null {
  let rel: string;
  if (asset === "cover.jpg") {
    rel = asset;
  } else if (asset.startsWith("samples/")) {
    const file = asset.slice("samples/".length);
    if (!SAMPLE_FILE.test(file)) return null;
    rel = join("samples", file);
  } else if (asset.startsWith("storyboards/")) {
    // 参照图：storyboards/<样片名>/<NN>.jpg，两段都不许带路径分隔符
    const parts = asset.slice("storyboards/".length).split("/");
    if (parts.length !== 2) return null;
    const [dir, file] = parts;
    if (!dir || dir.includes("..") || !/^\d{2,3}\.jpg$/.test(file)) return null;
    rel = join("storyboards", dir, file);
  } else {
    return null;
  }
  const found = resolveScriptDir(name, tenantId);
  if (!found) return null;
  const p = join(found.dir, rel);
  return mediaExists(p) ? p : null;
}

/** 该名字是不是剧本（用于把剧本从「技能与工具」面板里摘掉） */
export function isScript(name: string, tenantId?: string): boolean {
  return getScript(name, tenantId) !== null;
}

/**
 * 解析 `skill:<name>/<相对路径>` 引用为技能目录下捆绑素材的绝对路径。
 * 用途：让技能自带默认素材（如 workflow 剧本自带的 BGM）能被工作流引擎直接用作 assemble 输入，
 * 无需用户每次另外上传。例：skill:custom-elevator-transition-workflow/bgm/elevator-transition-bgm.m4a
 * 安全：技能名走 SKILL_NAME 白名单；相对路径逐段禁 空/./../ 与反斜杠；解析后必须仍落在技能目录内且文件存在。
 */
export function resolveSkillAsset(ref: string, tenantId?: string): string | null {
  const m = /^skill:([^/]+)\/(.+)$/.exec(ref.trim());
  if (!m) return null;
  const [, name, rel] = m;
  const found = resolveScriptDir(name, tenantId);
  if (!found) return null;
  const parts = rel.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || p.includes("\\"))) return null;
  const p = join(found.dir, ...parts);
  const base = found.dir.endsWith("/") ? found.dir : `${found.dir}/`;
  if (!p.startsWith(base)) return null; // 防越界
  return existsSync(p) ? p : null;
}

// ─────────────────────────── 匹配 ───────────────────────────

export interface ScriptMatch {
  script: ScriptMeta;
  /** 0–100，仅用于排序与置信度分档，不做绝对解读 */
  score: number;
  /** 命中依据，直接展示给用户（"命中 女装、显瘦"） */
  reason: string;
}

export type Confidence = "high" | "medium" | "low";

export interface MatchResult {
  candidates: ScriptMatch[];
  confidence: Confidence;
  /** 一级类目 ID 精确命中（categoryIds 回填后才可能为真） */
  byCategoryId: boolean;
}

/**
 * 按商品信息给剧本打分排序。
 *
 * 三档依据，从强到弱：
 *   1. `categoryLevel1` 精确命中 categoryIds —— 最可靠，但要等运营回填真实类目 ID；
 *   2. 二级/一级类目名出现在文本里；
 *   3. keywords 命中数。
 *
 * 这一层是**确定性的预筛**，供选择弹层的「为当前商品推荐」即时展示，
 * 也作为 pick_script 工具给模型的候选集。最终选哪条由模型定（见 pickScriptTool.ts）。
 */
export function matchScripts(
  input: { text?: string; categoryLevel1?: string; limit?: number; tier?: Tier },
  tenantId?: string,
): MatchResult {
  const scripts = listScripts(tenantId, input.tier);
  const text = (input.text ?? "").toLowerCase();
  const catId = (input.categoryLevel1 ?? "").trim();
  const limit = input.limit ?? 5;

  let byCategoryId = false;
  const scored: ScriptMatch[] = scripts.map((s) => {
    let score = 0;
    const hits: string[] = [];

    if (catId && s.categoryIds.includes(catId)) {
      score += 100;
      byCategoryId = true;
      hits.push(inEnglish() ? `category ID ${catId}` : `类目 ID ${catId}`);
    }
    // 类目名出现在商品标题/用户描述里（二级比一级更具体，权重更高）
    if (s.category[1] && text.includes(s.category[1].toLowerCase())) {
      score += 30;
      hits.push(s.category[1]);
    }
    if (s.category[0] && text.includes(s.category[0].toLowerCase())) {
      score += 10;
      hits.push(s.category[0]);
    }
    for (const k of s.keywords) {
      if (k && text.includes(k.toLowerCase())) {
        score += 8;
        if (hits.length < 4) hits.push(k);
      }
    }
    // 同分时让用得多的、有样片的排前面
    score += Math.min(s.used, 20) * 0.1 + (s.samples.length ? 0.5 : 0);

    return { script: s, score, reason: inEnglish() ? (hits.length ? `Matched ${hits.join(", ")}` : "No direct match") : (hits.length ? `命中 ${hits.join("、")}` : "无明确命中") };
  });

  const candidates = scored.filter((c) => c.score >= 1).sort((a, b) => b.score - a.score).slice(0, limit);
  const top = candidates[0]?.score ?? 0;
  // 阈值按当前的主路径校准：categoryIds 尚未回填，实际靠类目名(30)与关键词(8/个)命中，
  // 16 分 = 命中 2 个关键词或 1 个一级类目名 + 1 个关键词，足以称"推测"。
  // categoryIds 回填后 high 档才会真正启用（精确命中 +100）。
  const confidence: Confidence = byCategoryId ? "high" : top >= 16 ? "medium" : "low";
  return { candidates, confidence, byCategoryId };
}

/** 给模型看的候选清单（标题 + 结构 + 适用），足够选、又不铺张 context */
export function renderCandidateList(candidates: ScriptMatch[]): string {
  return candidates
    .map((c, i) => {
      const s = c.script;
      const beats = s.beats.map((b) => b.name).join("→");
      return (
        `${i + 1}. ${s.name}｜${s.title}｜${s.category.join("/")}｜${s.duration}s ${beats}` +
        `\n   适用：${s.summary || s.description.slice(0, 60)}` +
        (c.score > 0 ? `\n   ${inEnglish() ? "Match" : "预筛"}: ${c.reason}` : "")
      );
    })
    .join("\n");
}

// ─────────────────────────── 使用统计 ───────────────────────────

interface UsageFile {
  /** 全局使用次数，用于排序与「用过 N 次」 */
  counts: Record<string, number>;
  /** 每租户最近用过的剧本（新→旧，最多 10 条），供选择弹层的「最近使用」 */
  recent: Record<string, string[]>;
  /** 匹配落空记录：类目 → 次数，产出「该补哪个类目」的缺口报表 */
  misses: Record<string, number>;
}

/** 函数而非常量：数据根可由 TIANMU_DATA_DIR 覆盖（见 paths.dataDir 的说明） */
const usageFile = () => join(dataDir(), "script-usage.json");
const EMPTY_USAGE: UsageFile = { counts: {}, recent: {}, misses: {} };

function readUsage(): UsageFile {
  try {
    const raw = JSON.parse(readFileSync(usageFile(), "utf8")) as Partial<UsageFile>;
    return {
      counts: raw.counts ?? {},
      recent: raw.recent ?? {},
      misses: raw.misses ?? {},
    };
  } catch {
    return { ...EMPTY_USAGE };
  }
}

function writeUsage(u: UsageFile): void {
  try {
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(usageFile(), JSON.stringify(u, null, 2), "utf8");
  } catch {
    /* 统计写失败不该影响出片 */
  }
}

/** 记一次使用：全局计数 + 该租户的最近使用 */
export function recordScriptUse(tenantId: string, name: string): void {
  if (!SKILL_NAME.test(name)) return;
  const u = readUsage();
  u.counts[name] = (u.counts[name] ?? 0) + 1;
  const recent = (u.recent[tenantId] ?? []).filter((n) => n !== name);
  recent.unshift(name);
  u.recent[tenantId] = recent.slice(0, 10);
  writeUsage(u);
}

/**
 * 记一次匹配落空（借用近似剧本或回落通用范式）。
 * 这是剧本库的需求信号：按类目聚合就知道下一批该给谁写剧本。
 */
export function recordScriptMiss(categoryHint: string): void {
  const key = categoryHint.trim().slice(0, 40) || "未知";
  const u = readUsage();
  u.misses[key] = (u.misses[key] ?? 0) + 1;
  writeUsage(u);
}

/** 该租户最近用过的剧本名（新→旧） */
export function recentScripts(tenantId: string): string[] {
  return readUsage().recent[tenantId] ?? [];
}

/** 类目缺口报表（匹配落空次数，多→少），供管理端排铺量优先级 */
export function scriptMisses(): { category: string; count: number }[] {
  return Object.entries(readUsage().misses)
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count);
}
