import { inEnglish, localize } from "./language.js";
/**
 * ToolHub —— 工具目录 + 租户按需装卸（与 skillhub.ts 对称：技能装软链，工具装名单）。
 *
 * 安装态存 `data/tenants/<id>/tools.json`，语义与技能一致：首访定型默认集、卸载是粘性的。
 *
 * 与 pi 的接法（几个已核实的硬约束，改动前务必看）：
 * - `createAgentSession({tools})` 会变成 allowedToolNames，**过滤工具注册表本身**（sdk.js:132 +
 *   agent-session.js:1914）。没列进去的工具运行时再也启不起来 → `tools` 必须传**全集**，
 *   再用 `session.setActiveToolsByName(已装)` 收窄。见 agent.ts 的 applyTenantTools。
 * - `read` 不可卸：没有它 pi 就不注入 <available_skills>（core/system-prompt.js:28），技能会全部消失。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { tenantPaths } from "./paths.js";
import type { SessionContext } from "./agents.js";
import { createAnalyzeVideoTool } from "./tools/analyzeVideoTool.js";
import { createDownloadMediaTool } from "./tools/downloadMediaTool.js";
import { createResolveShareLinkTool } from "./tools/resolveShareLink.js";
import { createExecuteWorkflowTool } from "./tools/executeWorkflowTool.js";
import { createGenerateAudioTool } from "./tools/generateAudio.js";
import { createGenerateImageTool } from "./tools/generateImage.js";
import { createGenerateVideoTool } from "./tools/generateVideo.js";
import { createMediaEditTool } from "./tools/mediaEditTool.js";
import {
  createGetAgentTool,
  createUpdateAgentTool,
} from "./tools/agentEditTools.js";
import { createPatchAgentPromptTool } from "./tools/agentPromptPatchTool.js";
import { createSkillExecTool } from "./tools/skillExec.js";
import { createRuntimeContextTool } from "./tools/runtimeContext.js";
import {
  createMemoryCanvasTool,
  createMemoryGetTool,
  createMemorySearchTool,
  createMemoryWriteTool,
} from "./tools/memoryTools.js";
import { createManageInstallsTool, createSetSkillTagsTool } from "./tools/hubAdminTools.js";
import { createListCapabilitiesTool } from "./tools/listCapabilitiesTool.js";
import { createSkillTool } from "./tools/createSkillTool.js";
import { createPickScriptTool } from "./tools/pickScriptTool.js";
import { createShoppingSearchTool } from "./tools/shoppingSearch.js";
import { createWebSearchTool } from "./tools/webSearch.js";

/** 装配工具需要的路径（来自 agent.ts 的租户目录） */
export interface ToolBuildOpts {
  mediaDir: string;
  skillsDir: string;
  mediaReadPrefix?: string;
}

/** read/ls/find 由 agent.ts 单独装配（受限白名单依赖租户目录），这里只登记它们常驻不可卸 */
export const BUILTIN_TOOLS = ["read", "ls", "find"] as const;
const BUILTIN_SET = new Set<string>(BUILTIN_TOOLS);

export type ToolGroup = "视频生成" | "素材处理" | "搜索选品" | "技能" | "剧本库" | "智能体" | "运行时";

/** 目录条目：分组 + 是否默认装 + 工厂 */
interface CatalogEntry {
  group: ToolGroup;
  defaultOn: boolean;
  create: (ctx: SessionContext, opts: ToolBuildOpts) => ToolDefinition;
}

/** 可安装工具及其默认安装状态。 */
const CATALOG: Record<string, CatalogEntry> = {
  generate_video: {
    group: "视频生成",
    defaultOn: true,
    create: (ctx, o) =>
      createGenerateVideoTool({
        mediaDir: o.mediaDir,
        mediaUrlPrefix: "/media",
        getBackend: () => ctx.videoBackend,
        getFirstFrame: () => ctx.productImageDataUrl,
        getAudio: () => ctx.lastAudioUrl,
      }),
  },
  generate_image: {
    group: "视频生成",
    defaultOn: true,
    create: (ctx, o) =>
      createGenerateImageTool({
        mediaDir: o.mediaDir,
        mediaUrlPrefix: "/media",
        getReferenceImage: () => ctx.productImageDataUrl,
      }),
  },
  generate_audio: {
    group: "视频生成",
    defaultOn: false,
    // 生成的音频记进会话，音驱后端的 generate_video 会拿它当驱动音频
    create: (ctx, o) =>
      createGenerateAudioTool({
        mediaDir: o.mediaDir,
        mediaUrlPrefix: "/media",
        onGenerated: (info) => {
          ctx.lastAudioUrl = info.url;
        },
      }),
  },
  execute_workflow: {
    group: "视频生成",
    defaultOn: true,
    create: (ctx, o) =>
      createExecuteWorkflowTool({
        mediaDir: o.mediaDir,
        mediaUrlPrefix: "/media",
        getBackend: () => ctx.videoBackend,
        getProductImage: () => ctx.productImageDataUrl,
        getTenantId: () => ctx.tenantId,
      }),
  },

  analyze_video: {
    group: "素材处理",
    defaultOn: true,
    create: (ctx, o) => createAnalyzeVideoTool({ sessionId: ctx.sessionId, mediaDir: o.mediaDir }),
  },
  download_media: {
    group: "素材处理",
    defaultOn: true,
    create: (_ctx, o) =>
      createDownloadMediaTool({
        mediaUrlPrefix: "/media",
        mediaDir: o.mediaDir,
        readPathPrefix: o.mediaReadPrefix,
      }),
  },
  media_edit: {
    group: "素材处理",
    defaultOn: true,
    create: (_ctx, o) => createMediaEditTool({ mediaDir: o.mediaDir, mediaUrlPrefix: "/media" }),
  },
  // 默认不装：抓的是别家平台的页面，属于按需开启的能力，不该给每个租户默认带上
  resolve_share_link: {
    group: "素材处理",
    defaultOn: false,
    create: (_ctx, o) =>
      createResolveShareLinkTool({
        mediaUrlPrefix: "/media",
        mediaDir: o.mediaDir,
        readPathPrefix: o.mediaReadPrefix,
      }),
  },

  search_products: {
    group: "搜索选品",
    defaultOn: true,
    create: (ctx) => createShoppingSearchTool({ sessionId: ctx.sessionId }),
  },
  web_search: { group: "搜索选品", defaultOn: true, create: () => createWebSearchTool() },

  pick_script: {
    group: "剧本库",
    defaultOn: true,
    create: (ctx) =>
      createPickScriptTool({
        getTenantId: () => ctx.tenantId,
        onPicked: (info) => {
          ctx.pickedScript = info;
        },
      }),
  },

  list_capabilities: {
    group: "智能体",
    defaultOn: true,
    create: (ctx) =>
      createListCapabilitiesTool({
        getTenantId: () => ctx.tenantId,
        // 给**全量**（含未装）：要能装就得先看得见。基座 read/ls/find 滤掉——常驻不可卸，列了只是噪音。
        allTools: (tenantId) =>
          listTools(tenantId ?? "default")
            .filter((t) => !t.builtin)
            .map((t) => ({
              name: t.name,
              label: t.label,
              description: t.description,
              group: t.group,
              installed: t.installed,
            })),
      }),
  },
  /** 技能脚本使用的运行时工具。 */
  exec: {
    group: "运行时",
    defaultOn: true,
    create: (ctx) => createSkillExecTool({ getTenantId: () => ctx.tenantId }),
  },
  get_runtime_context: {
    group: "运行时",
    defaultOn: true,
    create: (ctx) =>
      createRuntimeContextTool({
        getTenantId: () => ctx.tenantId,
        getSessionId: () => ctx.sessionId,
        getAgentId: () => ctx.agentId,
        getVideoBackend: () => ctx.videoBackend,
      }),
  },
  memory_search: {
    group: "运行时",
    defaultOn: true,
    create: (ctx) =>
      createMemorySearchTool({ getTenantId: () => ctx.tenantId, getSessionId: () => ctx.sessionId, getAgentId: () => ctx.agentId }),
  },
  memory_get: {
    group: "运行时",
    defaultOn: true,
    create: (ctx) =>
      createMemoryGetTool({ getTenantId: () => ctx.tenantId, getSessionId: () => ctx.sessionId, getAgentId: () => ctx.agentId }),
  },
  memory_write: {
    group: "运行时",
    defaultOn: true,
    create: (ctx) =>
      createMemoryWriteTool({ getTenantId: () => ctx.tenantId, getSessionId: () => ctx.sessionId, getAgentId: () => ctx.agentId }),
  },
  memory_update_canvas: {
    group: "运行时",
    defaultOn: true,
    create: (ctx) =>
      createMemoryCanvasTool({ getTenantId: () => ctx.tenantId, getSessionId: () => ctx.sessionId, getAgentId: () => ctx.agentId }),
  },
  get_agent: {
    group: "智能体",
    defaultOn: true,
    create: (ctx) =>
      createGetAgentTool({
        getTenantId: () => ctx.tenantId,
        installedToolNames: (tenantId) => listEnabledTools(tenantId),
      }),
  },
  update_agent: {
    group: "智能体",
    defaultOn: true,
    create: (ctx) =>
      createUpdateAgentTool({
        getTenantId: () => ctx.tenantId,
        installedToolNames: (tenantId) => listEnabledTools(tenantId),
      }),
  },
  patch_agent_prompt: {
    group: "智能体",
    defaultOn: true,
    create: (ctx) =>
      createPatchAgentPromptTool({
        getTenantId: () => ctx.tenantId,
        installedToolNames: (tenantId) => listEnabledTools(tenantId),
      }),
  },
  manage_installs: {
    group: "智能体",
    defaultOn: true,
    create: (ctx) =>
      createManageInstallsTool({
        getTenantId: () => ctx.tenantId,
        // 同模块内的函数，直接给；工具那侧不 import 本模块以断环
        setToolEnabled: (tenantId, name, on) => setToolEnabled(tenantId, name, on),
        markReload: () => {
          ctx.pendingReload = true;
        },
      }),
  },
  set_skill_tags: {
    group: "智能体",
    defaultOn: true,
    create: (ctx) =>
      createSetSkillTagsTool({
        getTenantId: () => ctx.tenantId,
        setToolEnabled: (tenantId, name, on) => setToolEnabled(tenantId, name, on),
        markReload: () => {
          ctx.pendingReload = true;
        },
      }),
  },

  create_skill: {
    group: "技能",
    defaultOn: true,
    create: (ctx, o) =>
      createSkillTool({
        skillsDir: o.skillsDir,
        markReload: () => {
          ctx.pendingReload = true;
        },
        // 标签/元数据由 create_skill 直接写进 SKILL.md frontmatter（剧本库那套），不再另写 meta 文件。
        // 四维标签（category/genre/angle/av）仍可在技能库面板手动维护，见 /api/skillhub/tags。
      }),
  },
};

/** 全部工具名（= 交给 pi 的 allowedToolNames 全集，不含单独装配的 read） */
export function allToolNames(): string[] {
  return Object.keys(CATALOG);
}

function isKnownTool(name: string): boolean {
  return name in CATALOG;
}

/** 实例化全部工具（注册表全集）。激活哪些由 applyTenantTools 决定。 */
export function buildAllTools(ctx: SessionContext, opts: ToolBuildOpts): ToolDefinition[] {
  return [
    ...Object.values(CATALOG).map((e) => e.create(ctx, opts)),
  ];
}

export interface ToolInfo {
  name: string;
  label: string;
  description: string;
  group: ToolGroup | "基础";
  installed: boolean;
  /** 内置常驻、不可卸（read） */
  builtin?: boolean;
}

/** 目录 + 某租户的安装态，供 Hub 面板展示 */
const englishToolInfo: Record<string, [string, string]> = {
  read: ["Read file", "Read a skill or media asset from a permitted directory. Required to load skills."],
  ls: ["List directory", "List files and media assets in a permitted directory."],
  find: ["Find files", "Find files by name or pattern in a permitted directory."],
  generate_video: ["Generate video", "Render a video from a prompt, with optional reference frames and audio."],
  generate_image: ["Generate image", "Generate a still image or a reference frame for a shot."],
  generate_audio: ["Generate audio", "Generate an audio asset for a video."],
  execute_workflow: ["Run workflow", "Execute a graph of media tasks and assemble the final video. Reuse previous node outputs for revisions."],
  analyze_video: ["Analyze video", "Analyze a reference clip’s shots, motion, dialogue, and sound."],
  download_media: ["Download media", "Save a remote media asset to the workspace for use in later steps."],
  media_edit: ["Edit media", "Trim, transform, or combine existing media assets."],
  resolve_share_link: ["Resolve shared link", "Resolve a shared media link to its underlying media resources."],
  search_products: ["Search products", "Search the configured product catalog by keyword."],
  web_search: ["Search the web", "Find current sources for product research and creative planning."],
  pick_script: ["Select script", "Select a script for the current product and load its production instructions."],
  list_capabilities: ["List capabilities", "Show the skills and tools available to this agent."],
  exec: ["Run skill command", "Run a command within the skill execution environment."],
  get_runtime_context: ["Read runtime context", "Read context fields for the current workspace and session."],
  memory_search: ["Search memory", "Search saved workspace memories for relevant information."],
  memory_get: ["Read memory", "Retrieve a saved memory entry."],
  memory_write: ["Write memory", "Save a memory entry for future conversations."],
  memory_update_canvas: ["Update memory canvas", "Update the workspace’s persistent memory canvas."],
  get_agent: ["Get agent settings", "Read the current agent configuration."],
  update_agent: ["Update agent settings", "Update the selected agent’s configuration."],
  patch_agent_prompt: ["Edit agent prompt", "Apply targeted changes to an agent’s system prompt."],
  manage_installs: ["Manage installations", "Install or remove workspace skills and tools."],
  set_skill_tags: ["Edit skill tags", "Set the taxonomy tags used to filter skills."],
  create_skill: ["Create skill", "Save a reusable skill or script in this workspace."],
};

export function listTools(tenantId: string): ToolInfo[] {
  const enabled = new Set(listEnabledTools(tenantId));
  // 工厂无副作用（provider 只是 new，网络在调用时才发生），可以安全实例化一遍取元数据
  const dummyCtx: SessionContext = { sessionId: "" };
  const dummyOpts: ToolBuildOpts = { mediaDir: "", skillsDir: "" };
  const out: ToolInfo[] = [
    {
      name: "read",
      label: "读取文件",
      description: "读技能与素材（受限目录）。技能加载依赖它，不可卸载。",
      group: "基础",
      installed: true,
      builtin: true,
    },
    {
      name: "ls",
      label: "列目录",
      description: "列出受限目录下的文件（发现 sfx/bgm 素材库、旧素材）。常驻，不可卸载。",
      group: "基础",
      installed: true,
      builtin: true,
    },
    {
      name: "find",
      label: "查找文件",
      description: "在受限目录下按名字/通配搜文件。常驻，不可卸载。",
      group: "基础",
      installed: true,
      builtin: true,
    },
  ];
  const push = (t: ToolDefinition, group: ToolGroup) =>
    out.push({
      name: t.name,
      label: t.label || t.name,
      description: t.description ?? "",
      group,
      installed: enabled.has(t.name),
    });
  for (const [name, e] of Object.entries(CATALOG)) {
    try {
      push(e.create(dummyCtx, dummyOpts), e.group);
    } catch {
      // 取不到元数据就退化成只显示名字，不让整张表挂掉
      out.push({ name, label: name, description: "", group: e.group, installed: enabled.has(name) });
    }
  }
  if (inEnglish()) {
    for (const tool of out) {
      const translation = englishToolInfo[tool.name];
      if (translation) [tool.label, tool.description] = translation;
    }
  }
  return out;
}

// ---------------- 租户安装态 ----------------

const TOOLS_FILE = "tools.json";

function toolsFile(tenantId: string): string {
  return join(tenantPaths(tenantId).base, TOOLS_FILE);
}

export function defaultToolNames(): string[] {
  const fromCatalog = Object.entries(CATALOG)
    .filter(([, e]) => e.defaultOn)
    .map(([name]) => name);
  // 只保留桥接包真的提供的那些——包降级/换版本时不该往安装态里写不存在的名字
  return fromCatalog;
}

/** 读原始安装态文件；读不到返回空（调用方各自决定回落） */
function readToolsFile(tenantId: string): { enabled?: unknown; known?: unknown } | null {
  const f = toolsFile(tenantId);
  if (!existsSync(f)) return null;
  try {
    return JSON.parse(readFileSync(f, "utf8")) as { enabled?: unknown; known?: unknown };
  } catch {
    return null;
  }
}

/**
 * 某租户已装的工具名。
 * 文件不存在 = 还没定型 → 返回默认集（真正落盘由 ensureDefaultTools 做）。
 */
export function listEnabledTools(tenantId?: string): string[] {
  const raw = readToolsFile(tenantId ?? "default");
  if (!raw || !Array.isArray(raw.enabled)) return defaultToolNames();
  // 过滤掉已下线的工具名，避免旧文件把不存在的工具带进白名单
  return raw.enabled.filter((n): n is string => typeof n === "string" && isKnownTool(n));
}

/**
 * 写安装态。`known` 记下写入时目录里有哪些工具——用来区分
 * 「用户卸掉的」和「当时还不存在的」，否则新增工具永远发不出去（见 ensureDefaultTools）。
 */
function writeEnabled(tenantId: string, names: string[]): void {
  const tp = tenantPaths(tenantId);
  mkdirSync(tp.base, { recursive: true });
  writeFileSync(
    toolsFile(tenantId),
    JSON.stringify({ enabled: [...new Set(names)], known: allToolNames() }, null, 2),
    "utf8",
  );
}

/**
 * 引入 `known` 字段之前就已存在的工具（主分支当时的 CATALOG）。
 * 老格式 tools.json 只有 enabled，分不清某工具「被用户卸掉」还是「当时还不存在」；
 * 这份快照把界划在引入剧本库那次改动：之前的工具不在 enabled 里就是用户卸的、别装回；
 * 之后新增的（pick_script 起）才补发。所有租户迁移过一遍后可删。
 */
const LEGACY_KNOWN_TOOLS = [
  "generate_video",
  "generate_image",
  "generate_audio",
  "execute_workflow",
  "analyze_video",
  "download_media",
  "media_edit",
  "search_products",
  "web_search",
  "create_skill",
];

/**
 * 首访定型 + 新增工具补发。
 * 首访：默认集落盘，之后卸载是粘性的。
 * 之后每次：把目录里**新出现的** defaultOn 工具补进来（只看 `known` 之外的名字，
 * 用户主动卸掉的不会被装回）——否则老租户的 tools.json 是首访快照，pick_script 永远到不了他们手上。
 */
export function ensureDefaultTools(tenantId?: string): void {
  const id = tenantId ?? "default";
  const raw = readToolsFile(id);
  if (!raw || !Array.isArray(raw.enabled)) {
    writeEnabled(id, defaultToolNames());
    return;
  }
  const known = new Set(
    Array.isArray(raw.known)
      ? raw.known.filter((n): n is string => typeof n === "string")
      : LEGACY_KNOWN_TOOLS, // 老格式没有 known，用引入该字段时的目录快照当基线
  );
  const fresh = defaultToolNames().filter((n) => !known.has(n));
  // known 缺失（老格式）或确有新工具时都重写，把 known 补上
  if (fresh.length || !Array.isArray(raw.known)) {
    writeEnabled(id, [...listEnabledTools(id), ...fresh]);
  }
}

/** 装/卸一个工具。read/ls/find 是内置常驻，拒绝卸载。 */
export function setToolEnabled(tenantId: string, name: string, on: boolean): void {
  if (BUILTIN_SET.has(name)) {
    throw new Error(localize(`${name} is a required built-in tool`, `「${name}」是内置工具，常驻不可卸载`));
  }
  if (!isKnownTool(name)) throw new Error(localize(`Unknown tool: ${name}`, `没有这个工具：${name}`));
  ensureDefaultTools(tenantId);
  const cur = new Set(listEnabledTools(tenantId));
  on ? cur.add(name) : cur.delete(name);
  writeEnabled(tenantId, [...cur]);
}
