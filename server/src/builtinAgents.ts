import { localizedFile } from "./language.js";
/** 从磁盘读取内置智能体配置和提示词；更新后的配置在新会话生效。 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { AGENTHUB_DIR, REPO_ROOT } from "./paths.js";

/**
 * `system.md` 的编解码。**写与读必须互为逆运算**，否则提示词会被静默改掉一个字符，
 * 而提示词改一个字就足以污染后面所有评测结论、且极难追查。
 *
 * 规则：写时补一个 `\n`，读时去掉**至多一个**结尾 `\n`。
 *
 * 编辑器可能自动追加换行；只移除最后一个文件终止符。
 */
export function encodeSystemMd(prompt: string): string {
  return `${prompt}\n`;
}
export function decodeSystemMd(file: string): string {
  return file.replace(/\r\n/g, "\n").replace(/\n$/, "");
}

/** agent.json 允许出现的字段。多一个就报错——见下面 `unknown key` 的理由 */
const ALLOWED_KEYS = new Set([
  "label",
  "skills",
  "tools",
  "videoBackend",
  "model",
  "thinkingLevel",
  "temperature",
  "id", // 允许写，但必须与目录名一致
  "notes", // 一句话备注的逃生口；长篇「为什么」写进同目录 NOTES.md
]);

/** 装载结果：字段未经归一化，由 agenthub.ts 用与租户文件**同一个** normalize 处理 */
export interface RawBuiltin {
  id: string;
  label: string;
  systemPrompt: string;
  skills: string[] | null;
  tools: string[] | null;
  videoBackend?: string;
  model?: string;
  thinkingLevel?: string;
  temperature?: number;
}

function fail(id: string, msg: string): never {
  throw new Error(`内置体「${id}」装载失败：${msg}\n  目录：${relative(REPO_ROOT, join(AGENTHUB_DIR, id))}`);
}

function readOne(id: string): RawBuiltin {
  const dir = join(AGENTHUB_DIR, id);
  const jsonFile = join(dir, "agent.json");
  const mdFile = localizedFile(dir, "system.md");
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    fail(
      id,
      "目录不存在。它在 BUILTIN_AGENT_IDS 里但磁盘上没有——" +
        "要么忘了建目录，要么部署时漏了把 .pi/agenthub 打进镜像（Dockerfile 要显式 COPY）",
    );
  }
  if (!existsSync(jsonFile)) fail(id, "缺 agent.json");
  if (!existsSync(mdFile)) fail(id, "缺 system.md");

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(jsonFile, "utf8")) as Record<string, unknown>;
  } catch (e) {
    fail(id, `agent.json 不是合法 JSON：${(e as Error).message}`);
  }

  // 未知字段直接报错而不是忽略：`videoBackEnd` 这种大小写打错会被静默丢弃，
  // 表现成「配了但没生效」，比报错难查得多。本仓库的风格是宁可当场大声失败。
  for (const k of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(k)) {
      fail(id, `agent.json 里有不认识的字段 \`${k}\`（允许：${[...ALLOWED_KEYS].join(" / ")}）`);
    }
  }
  // 提示词只有一个来源。写进 agent.json 就等于把转义那套又请回来了
  if ("systemPrompt" in raw) fail(id, "提示词写在 system.md，不要写进 agent.json");
  if (raw.id !== undefined && raw.id !== id) fail(id, `agent.json 里的 id 是「${String(raw.id)}」，与目录名不一致`);
  if (typeof raw.label !== "string" || !raw.label.trim()) fail(id, "缺 label（或不是非空字符串）");

  /**
   * `skills` / `tools` **必须显式出现**，哪怕值是 null。
   *
   * 两者的 null 与 [] 语义完全不同（null = 跟随租户已装全部，[] = 一个都不给），
   * 而「键不存在」在租户那条路上被当作 null。对内置体来说这个默认很危险：
   * 出片体的 tools 是**刻意锁死**成 18 个的（防止租户装上购物工具后被连带拿到），
   * 万一哪次编辑把 tools 整键弄丢，它就会静默变回「跟随已装全部」——
   * 正好回到当初锁死要解决的那个问题，且没有任何报错。
   */
  for (const k of ["skills", "tools"] as const) {
    if (!(k in raw)) fail(id, `agent.json 必须显式写 ${k}（null = 跟随租户已装全部，[] = 一个都不给，两者不同）`);
    const v = raw[k];
    if (v !== null && !Array.isArray(v)) fail(id, `${k} 只能是数组或 null`);
    if (Array.isArray(v) && v.some((x) => typeof x !== "string")) fail(id, `${k} 里有非字符串元素`);
  }

  return {
    id,
    label: raw.label,
    systemPrompt: decodeSystemMd(readFileSync(mdFile, "utf8")),
    skills: raw.skills as string[] | null,
    tools: raw.tools as string[] | null,
    videoBackend: typeof raw.videoBackend === "string" ? raw.videoBackend : undefined,
    model: typeof raw.model === "string" ? raw.model : undefined,
    // thinkingLevel / temperature 的合法性校验交给 agenthub 的 normalize，
    // 与租户文件走同一条路——两条路各校验一遍迟早会不一致
    thinkingLevel: typeof raw.thinkingLevel === "string" ? raw.thinkingLevel : undefined,
    temperature: typeof raw.temperature === "number" ? raw.temperature : undefined,
  };
}

/**
 * 按给定顺序装载全部内置体。`ids` 就是 `BUILTIN_AGENT_IDS`——
 * 它同时是**成员名单**和**左边栏顺序**，文件夹本身没有顺序。
 *
 * 双向校验：名单里有、磁盘上没有 → 报错（见 readOne）；磁盘上有、名单里没有 → 也报错。
 * 后者是「建了目录忘了登记」，今天这种错只能靠在界面上发现某个体没出现来察觉。
 */
export function loadBuiltinAgents(ids: readonly string[]): RawBuiltin[] {
  if (!existsSync(AGENTHUB_DIR)) {
    throw new Error(
      `内置体目录不存在：${relative(REPO_ROOT, AGENTHUB_DIR)}\n` +
        "本地是仓库里就该有的目录；容器里则多半是 Dockerfile 漏了 COPY .pi/agenthub。",
    );
  }
  const known = new Set(ids);
  const orphans = readdirSync(AGENTHUB_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("_") && !known.has(e.name))
    .map((e) => e.name);
  if (orphans.length) {
    throw new Error(
      `${relative(REPO_ROOT, AGENTHUB_DIR)} 下有孤儿目录：${orphans.join("、")}\n` +
        "建了目录但没加进 agenthub.ts 的 BUILTIN_AGENT_IDS——加进去（顺序即左边栏顺序），或删掉目录。",
    );
  }
  return ids.map(readOne);
}
