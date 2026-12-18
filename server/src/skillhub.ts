/**
 * SkillHub —— 中心技能库 + 租户按需安装。
 *
 * 库：`.pi/skillhub/<skill>/SKILL.md`，唯一真源，**不做版本**（改了即全租户生效）。
 * 安装：在租户目录 `data/tenants/<id>/skills/` 下建一个指向库的**相对软链接**；卸载即删链接。
 * pi 的 loadSkillsFromDir 原生跟随软链（core/skills.js 里 isSymbolicLink→statSync 解引用），
 * 所以装完不需要任何额外加载逻辑；断链会被它静默跳过。
 *
 * 库放 `.pi/skillhub` 而非 `.pi/skills` 是刻意的：pi 只自动发现 `.pi/skills`，
 * 放这儿可确保「库里的技能不会自动漏给所有 agent」，一律得先装。
 *
 * 安全：技能名一律按 pi 自身的命名规则 /^[a-z0-9-]+$/ 校验（顺带挡目录穿越）；
 * 卸载只对软链生效，租户自建的 custom-* 真目录一律拒删。
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  statSync,
  symlinkSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { localize } from "./language.js";
import { dirname, extname, join, relative } from "node:path";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { parse as yamlParse, stringify as yamlStringify } from "yaml";
import { SKILLHUB_DIR, tenantPaths } from "./paths.js";

export { SKILLHUB_DIR };

/** 技能名规则：与 pi 的 validateName 一致（小写字母/数字/连字符） */
const SKILL_NAME = /^[a-z0-9-]+$/;

/** 新租户默认安装的技能集：null = 库里全部（开箱即用，管理员再按需卸载） */
const DEFAULT_INSTALL: string[] | null = null;

/**
 * 「默认技能集已初始化」标记：有它就不再整包重装，保证卸载是粘性的（不会下次建会话又被装回）。
 * 内容是 JSON `{at, known}`——`known` 记下写入时库里有哪些技能，用来区分
 * 「管理员卸掉的」与「当时还不存在的」，否则**新加进库的技能永远发不到老租户手上**
 * （与 toolhub 的 tools.json.known 同一套机制，理由见 ensureDefaultInstall）。
 */
const INIT_MARKER = ".skillhub-init";

/**
 * 引入 `known` 字段之前就已存在的库技能（写这段时 .pi/skillhub 的全部）。
 * 老格式标记只有一行时间戳，分不清某技能「被管理员卸掉」还是「当时还没这个技能」；
 * 这份快照把界划在引入 skill-creator 那次改动：在此列里的、没装就是管理员卸的，别装回；
 * 之后新增的（skill-creator 起）才补发。所有租户迁移过一遍后可删。
 */
const LEGACY_KNOWN_SKILLS = [
  "custom-basics-lookbook-replica",
  "custom-elevator-transition-lookbook-replica",
  "custom-elevator-transition-workflow",
  "custom-fruit-hook-workflow",
  "decompose-script-to-workflow",
  "distill-skill",
  "distill-skill-workflow",
  "trend-product-selection",
  "video-analysis",
  "video-generation",
];

export interface HubSkill {
  name: string;
  description: string;
}

/** 技能目录里的一个文件（技能不止 SKILL.md，可能带参考资料/子目录） */
export interface SkillFile {
  /** 相对技能目录的路径，如 SKILL.md、prompt-design.md、refs/a.md */
  path: string;
  /** 文本文件带内容；二进制只给尺寸供列出 */
  content?: string;
  size: number;
  truncated?: boolean;
}

/**
 * custom 技能的四维标签（都可空）：
 * category=适用品类 / genre=内容体裁 / angle=卖点角度 / av=视听语言。
 * av 值按行业要素分 7 组（镜头/构图/光影色彩/剪辑/声音/场面调度/字幕包装），分组仅前端折叠展示用，
 * 值本身平铺存储。**不写进 SKILL.md**——存独立 meta 文件（hub / 租户各一份），与技能正文解耦。
 */
export const TAG_DIMS = ["category", "genre", "angle", "av"] as const;
export type TagDim = (typeof TAG_DIMS)[number];
export type SkillTags = Record<TagDim, string[]>;

/** 一个技能的元信息（独立于 SKILL.md 维护）：标签 + 视频示例地址 */
export interface SkillMeta {
  tags: SkillTags;
  /** 视频示例：hub 相对路径 / /media/xxx / http(s)://；由维护者手填 */
  example?: string;
}

/** 空标签 */
export function emptyTags(): SkillTags {
  return { category: [], genre: [], angle: [], av: [] };
}

/** 已安装项：linked=从库装的软链 / custom=租户自建真目录 / broken=软链目标已不存在 */
export interface InstalledSkill {
  name: string;
  kind: "linked" | "custom" | "broken";
  description?: string;
  /** 三维标签，仅 custom-* 技能带（来自 meta：租户优先→hub） */
  tags?: SkillTags;
  /** 视频示例可播放地址（已归一：http/-/media 原样，hub 相对路径→/api/skillhub/example） */
  exampleUrl?: string;
  /** linked/broken 时的软链目标（相对路径，原样回显便于排查） */
  target?: string;
}

/** 是否 custom 技能（带 tag、可被「做同款」挑选、可编辑标签） */
export function isCustomSkill(name: string): boolean {
  return name.startsWith("custom-");
}

/** 把任意值归一成去重字符串数组（挡 meta 里写成字符串/null 的情况） */
function toStrArray(v: unknown): string[] {
  const arr = Array.isArray(v) ? v : v == null ? [] : [v];
  const out: string[] = [];
  for (const x of arr) {
    const s = String(x).trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

// ---------------- 技能元信息（tags + example）：独立 meta 文件 ----------------

const META_FILE = "skills-meta.yaml";

/** hub 技能 meta（管理员维护） */
function hubMetaPath(): string {
  return join(SKILLHUB_DIR, META_FILE);
}
/** 某租户自建技能 meta（该租户维护） */
function tenantMetaPath(tenantId?: string): string {
  return join(tenantPaths(tenantId).base, META_FILE);
}

type MetaMap = Record<string, { tags?: Record<string, unknown>; example?: unknown }>;

/** 读一份 meta 文件（yaml map）；不存在/坏 → 空 */
function readMetaFile(path: string): MetaMap {
  if (!existsSync(path)) return {};
  try {
    const m = yamlParse(readFileSync(path, "utf8"));
    return m && typeof m === "object" ? (m as MetaMap) : {};
  } catch {
    return {};
  }
}

/** 归一一条 meta 记录 */
function normMeta(raw: MetaMap[string] | undefined): SkillMeta {
  const t = (raw?.tags ?? {}) as Record<string, unknown>;
  const tags = emptyTags();
  for (const d of TAG_DIMS) tags[d] = toStrArray(t[d]);
  return {
    tags,
    example: typeof raw?.example === "string" && raw.example.trim() ? raw.example.trim() : undefined,
  };
}

/** 取一个技能的 meta：租户 meta 优先，回落 hub meta（都无 → 空标签） */
export function getSkillMeta(name: string, tenantId?: string): SkillMeta {
  const tenant = readMetaFile(tenantMetaPath(tenantId))[name];
  if (tenant) return normMeta(tenant);
  return normMeta(readMetaFile(hubMetaPath())[name]);
}

/** 读一个技能的三维标签（= getSkillMeta().tags） */
export function readTags(name: string, tenantId?: string): SkillTags {
  return getSkillMeta(name, tenantId).tags;
}

/**
 * 把 meta.example 归一成前端可播放地址：
 * http(s)/-/media 原样；其余视为 hub 相对路径 → 走 /api/skillhub/example 路由。
 */
export function resolveExampleUrl(name: string, tenantId?: string): string | undefined {
  const ex = getSkillMeta(name, tenantId).example;
  if (!ex) return undefined;
  if (/^https?:\/\//i.test(ex) || ex.startsWith("/media/")) return ex;
  return `/api/skillhub/example?name=${encodeURIComponent(name)}`;
}

/** 解析 meta.example 为 .pi/skillhub 下的本地文件绝对路径（供 example 路由 serveFile）。仅本地相对路径有效。 */
export function exampleLocalPath(name: string, tenantId?: string): string | undefined {
  if (!SKILL_NAME.test(name)) return undefined;
  const ex = getSkillMeta(name, tenantId).example;
  if (!ex || /^https?:\/\//i.test(ex) || ex.startsWith("/media/")) return undefined;
  // 相对 .pi/skillhub；basename 段防穿越靠 join 后的前缀校验（调用方 safeJoin 亦可）
  const p = join(SKILLHUB_DIR, ex.replace(/^\/+/, ""));
  return p.startsWith(SKILLHUB_DIR) && existsSync(p) ? p : undefined;
}

/** 写入某个 tenant/hub meta 文件里一个技能的 tags，保留其它条目与该技能的 example */
function writeTagsInto(path: string, name: string, tags: Partial<SkillTags>): SkillTags {
  const map = readMetaFile(path);
  const next = emptyTags();
  for (const d of TAG_DIMS) next[d] = toStrArray(tags[d]);
  const entry = map[name] ?? {};
  const tagObj: Record<string, string[]> = {};
  for (const d of TAG_DIMS) if (next[d].length) tagObj[d] = next[d];
  if (Object.keys(tagObj).length) entry.tags = tagObj;
  else delete entry.tags;
  // 记录为空（无 tags 也无 example）→ 删掉该 key，保持文件干净
  if (!entry.tags && (entry.example == null || entry.example === "")) delete map[name];
  else map[name] = entry;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, yamlStringify(map), "utf8");
  return next;
}

/**
 * 租户改**自己自建**技能（真目录 custom-*）的标签 → 写租户 meta。
 * 软链（hub 技能）一律拒绝：那是系统技能，只有管理员能改（见 setHubSkillTags）。
 */
export function setTenantSkillTags(tenantId: string, name: string, tags: Partial<SkillTags>): SkillTags {
  if (!SKILL_NAME.test(name)) throw new Error(localize(`Invalid skill name: ${name}`, `技能名非法：${name}`));
  if (!isCustomSkill(name)) throw new Error(localize(`Only custom skills can be tagged: ${name}`, `只有自建 custom 技能可以打标签：${name}`));
  const link = join(tenantPaths(tenantId).skills, name);
  let st;
  try {
    st = lstatSync(link);
  } catch {
    throw new Error(localize(`${name} is not installed`, `「${name}」未安装`));
  }
  if (st.isSymbolicLink()) {
    throw new Error(localize(`Only an administrator can edit the tags for the built-in skill ${name}`, `「${name}」是系统技能（非自建），只有管理员能改其标签`));
  }
  return writeTagsInto(tenantMetaPath(tenantId), name, tags);
}

/** 管理员改 hub（系统）技能标签 → 写 hub meta。 */
export function setHubSkillTags(name: string, tags: Partial<SkillTags>): SkillTags {
  if (!SKILL_NAME.test(name)) throw new Error(localize(`Invalid skill name: ${name}`, `技能名非法：${name}`));
  if (!hubSkillPath(name)) throw new Error(localize(`Skill not found in the library: ${name}`, `技能库里没有「${name}」`));
  return writeTagsInto(hubMetaPath(), name, tags);
}

/** 校验技能 frontmatter，并报告可能影响发现或路由的问题。 */
export interface HubProblem {
  skill: string;
  fatal: boolean;
  why: string;
}

export function validateHub(): HubProblem[] {
  if (!existsSync(SKILLHUB_DIR)) return [];
  const out: HubProblem[] = [];
  const entries = hubSkillEntries();
  const dirs = entries.map((e) => e.name);
  for (const { name: d, dir } of entries) {
    const raw = readFileSync(join(dir, "SKILL.md"), "utf8");
    const m = /^---\n([\s\S]*?)\n---\n/.exec(raw);
    if (!m) {
      out.push({ skill: d, fatal: true, why: "frontmatter 缺失或未闭合（首行须是 ---）" });
      continue;
    }
    let fm: { name?: unknown; description?: unknown };
    try {
      fm = yamlParse(m[1]) as typeof fm;
    } catch (e) {
      const msg = String((e as Error).message).split("\n")[0];
      out.push({ skill: d, fatal: true, why: `YAML 解析失败：${msg}（多为 description 双引号里含裸引号，改用单引号包裹）` });
      continue;
    }
    if (fm?.name !== d) out.push({ skill: d, fatal: true, why: `name=${String(fm?.name)} 与目录名不一致` });
    if (!fm?.description) out.push({ skill: d, fatal: true, why: "description 缺失（它是触发依据，没有等于不会被触发）" });
    else if (typeof fm.description === "string" && fm.description.length > 1024) {
      out.push({ skill: d, fatal: false, why: `description ${fm.description.length} 字，超 1024（pi 不截断，但会挤占系统提示）` });
    }
  }
  // 重名：按 pi 实际加载结果查，能顺带抓出「目录数 ≠ 加载数」
  const loaded = loadSkillsFromDir({ dir: SKILLHUB_DIR, source: "project" }).skills.map((s) => s.name);
  const seen = new Set<string>();
  for (const n of loaded) {
    if (seen.has(n)) out.push({ skill: n, fatal: true, why: "重名，pi 去重后有技能被顶掉" });
    seen.add(n);
  }
  if (loaded.length !== dirs.length) {
    const lost = dirs.filter((d) => !loaded.includes(d));
    if (lost.length) out.push({ skill: lost.join("、"), fatal: true, why: `目录存在但 pi 没加载出来（${dirs.length} 个目录 → ${loaded.length} 个技能）` });
  }
  out.push(...danglingSkillRefs(entries));
  return out;
}

/** 检查本地剧本之间的技能引用。 */
const SKILL_REF = /\bcustom-(?:[a-z0-9]+-)+(?:workflow|replica|hardcut|cut|motion)\b/g;

function danglingSkillRefs(entries: { name: string; dir: string }[]): HubProblem[] {
  const exists = new Set(entries.map((e) => e.name));
  const out: HubProblem[] = [];
  for (const { name: d, dir } of entries) {
    const raw = readFileSync(join(dir, "SKILL.md"), "utf8");
    const bad = new Map<string, number>();
    for (const m of raw.matchAll(SKILL_REF)) {
      const ref = m[0];
      if (ref === d || exists.has(ref)) continue;
      // 跳过点号后的包名片段
      if (m.index !== undefined && raw[m.index - 1] === ".") continue;
      bad.set(ref, (bad.get(ref) ?? 0) + 1);
    }
    for (const [ref, n] of bad) {
      out.push({ skill: d, fatal: false, why: `点名了不存在的技能「${ref}」${n > 1 ? ` ×${n}` : ""}——路由到它等于路由到空气` });
    }
  }
  return out;
}

/** 库里全部技能（name + description；正文/附属文件走 readSkillFiles 懒取） */
export function listHub(): HubSkill[] {
  if (!existsSync(SKILLHUB_DIR)) return [];
  try {
    return loadSkillsFromDir({ dir: SKILLHUB_DIR, source: "project" })
      .skills.map((s) => ({ name: s.name, description: s.description ?? "" }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/** 可当文本预览的后缀；其余只列文件名与大小 */
const TEXT_EXT = new Set([".md", ".txt", ".json", ".yaml", ".yml", ".toml", ".csv", ".ts", ".js", ".css", ".html"]);
const MAX_FILE_BYTES = 128 * 1024;

/**
 * 读一个技能目录下的**全部**文件（含子目录）：技能不只有 SKILL.md，
 * 常带参考资料（如 prompt-design.md / tianmu-video-prompt-enhance.md）甚至子目录。
 * 优先读该租户装的那份（软链会被跟随），没装则读库里的。SKILL.md 排最前。
 */
export function readSkillFiles(name: string, tenantId?: string): SkillFile[] {
  if (!SKILL_NAME.test(name)) throw new Error(localize(`Invalid skill name: ${name}`, `技能名非法：${name}`));
  const candidates = [tenantId ? join(tenantPaths(tenantId).skills, name) : "", hubSkillPath(name) ?? ""].filter(Boolean);
  const dir = candidates.find((p) => existsSync(join(p, "SKILL.md")) || existsSync(p));
  if (!dir) throw new Error(localize(`Skill not found: ${name}`, `找不到技能「${name}」`));

  const out: SkillFile[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.isFile() || e.name.startsWith(".")) continue;
    const parent = (e as unknown as { parentPath?: string; path?: string }).parentPath ?? (e as unknown as { path: string }).path;
    const abs = join(parent, e.name);
    const rel = relative(dir, abs).split(/[\\/]/).join("/");
    let size = 0;
    try {
      size = statSync(abs).size;
    } catch {
      continue;
    }
    const file: SkillFile = { path: rel, size };
    if (TEXT_EXT.has(extname(e.name).toLowerCase())) {
      try {
        const buf = readFileSync(abs);
        file.content = buf.subarray(0, MAX_FILE_BYTES).toString("utf8");
        file.truncated = buf.length > MAX_FILE_BYTES;
      } catch {
        /* 读不到就只留文件名 */
      }
    }
    out.push(file);
  }
  // SKILL.md 置顶，其余按路径排
  return out.sort((a, b) =>
    a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path.localeCompare(b.path),
  );
}

/** 某租户已安装的技能（软链 + 自建），按名排序 */
/**
 * 修复指向库里、但库路径变了的软链（如技能被移进分组子目录）。
 *
 * 为什么要自愈：租户装技能是建**相对软链** skills/<name> -> ../../../../.pi/skillhub/<name>。
 * 库里一分组，这些链全部指空——而且是**静默**的：pi 加载不到就当技能不存在，
 * 表现是「装着的技能突然不触发」，和 frontmatter 坏掉的症状一模一样，极难查。
 * 别人拉了分组这个改动同样会中招，所以不能只在本机 reinstall 一次了事。
 *
 * 只修「已经断了、且按名字能在库里重新找到」的软链：
 * 租户自建的真实目录、指向别处的软链一律不碰。
 */
function healHubLinks(dir: string): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const link = join(dir, name);
    try {
      if (!lstatSync(link).isSymbolicLink()) continue; // 自建真目录
      if (existsSync(link)) continue; // 链是好的
      const hub = hubSkillPath(name);
      if (!hub) continue; // 库里也没有了：这是真的卸载/改名，交给 listInstalled 报断链
      unlinkSync(link);
      symlinkSync(relative(realpathSync(dir), realpathSync(hub)), link, "dir");
    } catch {
      /* 单条修不了不影响其余 */
    }
  }
}

export function listInstalled(tenantId: string): InstalledSkill[] {
  const dir = tenantPaths(tenantId).skills;
  if (!existsSync(dir)) return [];
  healHubLinks(dir);
  // 描述用 loader 现取（软链会被跟随；断链取不到，留空）
  const descByName = new Map<string, string>();
  try {
    for (const s of loadSkillsFromDir({ dir, source: "project" }).skills) {
      descByName.set(s.name, s.description ?? "");
    }
  } catch {
    /* 解析失败不影响列目录 */
  }

  const out: InstalledSkill[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(".")) continue;
    const p = join(dir, entry);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    // 三维标签 + 视频示例只对 custom-* 技能查 meta（租户优先→hub）
    const tags = isCustomSkill(entry) ? readTags(entry, tenantId) : undefined;
    const exampleUrl = isCustomSkill(entry) ? resolveExampleUrl(entry, tenantId) : undefined;
    if (st.isSymbolicLink()) {
      out.push({
        name: entry,
        kind: existsSync(p) ? "linked" : "broken",
        description: descByName.get(entry),
        tags,
        exampleUrl,
        target: safeReadlink(p),
      });
    } else if (st.isDirectory()) {
      out.push({ name: entry, kind: "custom", description: descByName.get(entry), tags, exampleUrl });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function safeReadlink(p: string): string | undefined {
  try {
    return readlinkSync(p);
  } catch {
    return undefined;
  }
}

/**
 * 库里技能的实际目录。**支持一层分组子目录**：
 *
 *   .pi/skillhub/<name>/SKILL.md           平铺（通用技能、租户自建）
 *   .pi/skillhub/<group>/<name>/SKILL.md   分组（按用途划分子目录）
 *
 * 为什么允许分组：13 个购物技能平摊在库根，和通用技能混成一片，加一个都要先在
 * 几十个目录里找位置。pi 的 loadSkillsFromDir 本身就递归，分组对它完全透明
 * ——真正要适配的是**我们自己**这些
 * 按 join(SKILLHUB_DIR, name) 拼路径的地方。
 *
 * **只递归一层**：再深该考虑拆库了；而且深层遍历会把技能自带的 references/
 * 子目录也当成分组扫进来。
 *
 * 租户侧不受影响：installSkill 建的软链始终是扁平的 skills/<name>，
 * 目标路径由 relative() 算出来，分不分组都对。
 */
export function hubSkillEntries(): { name: string; dir: string }[] {
  if (!existsSync(SKILLHUB_DIR)) return [];
  const out: { name: string; dir: string }[] = [];
  for (const top of readdirSync(SKILLHUB_DIR)) {
    const p = join(SKILLHUB_DIR, top);
    if (existsSync(join(p, "SKILL.md"))) {
      out.push({ name: top, dir: p });
      continue;
    }
    let subs: string[];
    try {
      subs = readdirSync(p);
    } catch {
      continue; // 文件（如 hub meta）不是目录
    }
    for (const sub of subs) {
      const q = join(p, sub);
      if (existsSync(join(q, "SKILL.md"))) out.push({ name: sub, dir: q });
    }
  }
  return out;
}

/** 按名字找库内目录（含分组）。找不到返回 undefined */
export function hubSkillPath(name: string): string | undefined {
  return hubSkillEntries().find((e) => e.name === name)?.dir;
}

/** 校验技能名合法且库里有；返回库内绝对路径 */
function hubPathOf(name: string): string {
  if (!SKILL_NAME.test(name)) {
    throw new Error(localize(`Invalid skill name: ${name}. Use lowercase letters, digits, or hyphens.`, `技能名非法：${name}（只允许小写字母、数字、连字符）`));
  }
  const p = hubSkillPath(name);
  if (!p) throw new Error(localize(`Skill not found in the library: ${name}`, `技能库里没有「${name}」`));
  return p;
}

/**
 * 安装：租户 skills 目录下建指向库的相对软链。
 * 幂等（已指向同一目标则直接返回）；与租户自建同名技能冲突时拒绝，避免覆盖租户数据。
 */
export function installSkill(tenantId: string, name: string): void {
  const hubPath = hubPathOf(name);
  const dir = tenantPaths(tenantId).skills;
  mkdirSync(dir, { recursive: true });
  const link = join(dir, name);
  // 相对软链：整个仓库搬移后依然有效
  const target = relative(realpathSync(dir), realpathSync(hubPath));

  let st;
  try {
    st = lstatSync(link);
  } catch {
    st = undefined;
  }
  if (st) {
    if (!st.isSymbolicLink()) {
      throw new Error(localize(`A workspace skill named ${name} already exists`, `「${name}」已是该租户自建技能（真实目录），不能用库里的同名技能覆盖`));
    }
    if (safeReadlink(link) === target) return; // 幂等
    unlinkSync(link); // 目标变了（如库路径调整）：重新指向
  }
  symlinkSync(target, link, "dir");
}

/** 卸载：只删软链；租户自建的真目录一律拒绝（那是租户数据，不是安装物） */
export function uninstallSkill(tenantId: string, name: string): void {
  if (!SKILL_NAME.test(name)) throw new Error(localize(`Invalid skill name: ${name}`, `技能名非法：${name}`));
  const link = join(tenantPaths(tenantId).skills, name);
  let st;
  try {
    st = lstatSync(link);
  } catch {
    return; // 本就没装，幂等
  }
  if (!st.isSymbolicLink()) {
    throw new Error(localize(`Manage the custom skill ${name} in the workspace skills directory`, `「${name}」是该租户自建技能，不能从技能库卸载（请到租户技能目录处理）`));
  }
  unlinkSync(link);
}

/**
 * 读标记里的 known 快照。
 * 标记不存在 → null（首访）；老格式（一行时间戳）→ LEGACY 基线且 legacy=true（待迁移成 JSON）。
 */
function readInitKnown(marker: string): { known: string[]; legacy: boolean } | null {
  if (!existsSync(marker)) return null;
  try {
    const raw = JSON.parse(readFileSync(marker, "utf8")) as { known?: unknown };
    if (Array.isArray(raw.known)) {
      return { known: raw.known.filter((n): n is string => typeof n === "string"), legacy: false };
    }
  } catch {
    /* 老格式是一行 ISO 时间戳，JSON.parse 会抛 → 落到下面用 LEGACY 基线 */
  }
  return { known: LEGACY_KNOWN_SKILLS, legacy: true };
}

function writeInitMarker(marker: string, known: string[]): void {
  writeFileSync(
    marker,
    `${JSON.stringify({ at: new Date().toISOString(), known: [...new Set(known)] }, null, 2)}\n`,
    "utf8",
  );
}

/**
 * 首访定型 + 新增技能补发（与 toolhub.ensureDefaultTools 对称）。
 *
 * 首访：装一遍默认技能集，落标记。之后管理员卸载掉的技能不会被悄悄装回来。
 * 之后每次：把库里**新出现的**技能（不在标记的 `known` 里）补装给该租户——
 * 否则老租户的技能目录是首访快照，往库里新加的技能（如 skill-creator）永远到不了他们手上，
 * 而依赖该技能的智能体会因 resolveAgent 取交集而拿到空技能集，表现为「体在但不会干活」。
 */
export function ensureDefaultInstall(tenantId?: string): void {
  const tp = tenantPaths(tenantId);
  const marker = join(tp.base, INIT_MARKER);
  const hub = listHub().map((s) => s.name);
  const prev = readInitKnown(marker);

  // 首访：整包装默认集
  if (prev === null) {
    mkdirSync(tp.skills, { recursive: true });
    const names = DEFAULT_INSTALL ?? hub;
    for (const name of names) {
      try {
        installSkill(tenantId ?? "default", name);
      } catch {
        /* 单个装不上（如与自建同名）不阻断其余 */
      }
    }
    writeInitMarker(marker, hub);
    return;
  }

  // 已定型：只补发库里新出现的技能（DEFAULT_INSTALL 给了名单时，只补其中的）
  const fresh = hub.filter(
    (n) => !prev.known.includes(n) && (DEFAULT_INSTALL === null || DEFAULT_INSTALL.includes(n)),
  );
  if (fresh.length) {
    mkdirSync(tp.skills, { recursive: true });
    for (const name of fresh) {
      try {
        installSkill(tenantId ?? "default", name);
      } catch {
        /* 同上：单个失败不阻断 */
      }
    }
  }
  // 有补发、或标记还是老的纯时间戳格式（需迁成 JSON，否则 LEGACY 基线永远删不掉）时才重写
  if (fresh.length || prev.legacy) writeInitMarker(marker, [...prev.known, ...hub]);
}
