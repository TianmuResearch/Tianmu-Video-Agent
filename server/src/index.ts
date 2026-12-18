import { localize, inEnglish, requestLanguage } from "./language.js";
import "./env.js";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, normalize, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  REPO_ROOT,
  applyAgentTools,
  createAgentSessionFor,
  getServices,
  resolveModelSpec,
  resolveModelSpecDetailed,
  tenantPaths,
  type AgentSessionEntry,
} from "./agent.js";
import {
  ensureDefaultInstall,
  exampleLocalPath,
  installSkill,
  listHub,
  listInstalled,
  readSkillFiles,
  setHubSkillTags,
  setTenantSkillTags,
  uninstallSkill,
} from "./skillhub.js";
import { ensureDefaultTools, listTools, setToolEnabled } from "./toolhub.js";
import { getAsset, repoRelKey } from "./blobstore.js";
import {
  categoryTree,
  getScript,
  getScriptPreview,
  getStoryboard,
  listScripts,
  matchScripts,
  readScriptBody,
  recentScripts,
  recordScriptUse,
  renderCandidateList,
  tierForBackend,
  scriptAssetPath,
  scriptMisses,
} from "./scripts.js";
import { searchProducts } from "./tools/shoppingSearch.js";
import {
  DEFAULT_THINKING,
  TEMPERATURE_MAX,
  TEMPERATURE_MIN,
  THINKING_LEVELS,
  getAgent,
  listAgents,
  normTemperature,
  saveAgent,
} from "./agenthub.js";
import { DEFAULT_MODEL_SPEC, MODEL_OPTIONS } from "./models.js";
import { ThinkSplitter, mapEvent } from "./sse.js";
import { TurnTiming } from "./turnTiming.js";
import { createShare, readShare, toPublic } from "./share.js";
import { pendingRefVideo } from "./refVideoStore.js";
import { MEDIA_DIR, parseHtmlAudioTimeline, renderHtmlToVideo } from "./media.js";
import { describeVideoBackend } from "./providers/index.js";
import { getTenant, getTenantId, tenantMiddleware } from "./tenant.js";
import { allSessions, allSkills, isAdmin, sessionDetail, tenantOverview } from "./admin.js";
import {
  isTurnInFlight,
  logEvent,
  logTurnStart,
  markTurnInFlight,
  readRecords,
  readTurns,
  subscribeSession,
  type LogRecord,
} from "./eventLog.js";

/** data:image/jpeg;base64,xxxx -> pi 的 ImageContent（供 agent 视觉上下文） */
function dataUrlToImageContent(dataUrl: string): ImageContent | null {
  const m = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl);
  if (!m) return null;
  return { type: "image", mimeType: m[1], data: m[2] };
}

const PORT = Number(process.env.PORT ?? 8787);
const WEB_DIST = resolve(REPO_ROOT, "web", "dist");
/** 上传商品图大小上限（data URI 字符串长度），约 12MB */
const MAX_IMAGE_CHARS = 12 * 1024 * 1024;

const sessions = new Map<string, AgentSessionEntry>();
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;

/** 该租户当前在内存里的会话 */
function tenantSessions(tenantId: string): AgentSessionEntry[] {
  return [...sessions.values()].filter((e) => (e.ctx.tenantId ?? "default") === tenantId);
}

/**
 * 技能/智能体定义变更后，让该租户在线会话立刻生效。
 * skillsOverride 每次都会重扫租户目录（见 agent.ts），所以 reload 一下就够。
 *
 * ⚠️ reload 之后必须补一次 applyAgentTools：pi 的 _refreshToolRegistry 在 allowedToolNames
 * 存在时会把**全部 allowed 工具重新激活**（agent-session.js:1967），不补就等于
 * "装个技能顺手把用户卸掉的工具全开回来"。
 */
async function reloadTenantSessions(tenantId: string): Promise<void> {
  for (const entry of tenantSessions(tenantId)) {
    try {
      await entry.session.reload();
    } catch (e) {
      if (process.env.DEBUG_EVENTS) console.warn("[hub] session reload 失败:", e);
    }
    applyAgentTools(entry);
    // 模型是建会话时定死的，reload 不会动它——改了「对话模型」得显式热切一次，
    // 否则用户改完要新开会话才生效（同一会话里换模型上下文照常延续）
    try {
      const spec = getAgent(tenantId, entry.ctx.agentId).model;
      if (spec) await entry.session.setModel(resolveModelSpec(await getServices(), spec));
    } catch (e) {
      if (process.env.DEBUG_EVENTS) console.warn("[hub] 切模型失败:", e);
    }
  }
}

/** 把浏览器带来的历史压成一段"对话回顾"，用于冷会话重放恢复上下文 */
function buildHistoryPreface(history: Array<{ role: string; text: string }>): string {
  const turns = history
    .filter((h) => h && typeof h.text === "string" && h.text.trim())
    .slice(-20) // 最近若干轮，避免过长
    .map((h) => `${h.role === "user" ? "用户" : "助手"}：${h.text.trim()}`)
    .join("\n");
  if (!turns) return "";
  return (
    "[对话历史回顾（供你恢复上下文，不要重复执行其中的动作，只需理解已发生的对话）]\n" +
    turns +
    "\n[历史结束，以下是用户的新消息]\n\n"
  );
}

const app = new Hono();
app.use("*", async (c, next) => {
  const host = new URL(c.req.url).hostname;
  const origin = c.req.header("origin");
  if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) return c.text("Local access required", 403);
  if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin))
    return c.text("Local origin required", 403);
  return next();
});
app.use("*", (c, next) => {
  const requested = c.req.header("Accept-Language") ?? "";
  const language = /^zh\b/i.test(requested) ? "zh" : "en";
  c.header("Vary", "Accept-Language", { append: true });
  return requestLanguage.run(language, next);
});
app.use("/api/*", tenantMiddleware);

app.get("/api/health", (c) => c.json({ ok: true }));

// 当前登录租户信息（身份透传解析出的 username/中文名/头像），供前端展示
app.get("/api/me", (c) => {
  const t = getTenant(c);
  return c.json({ tenantId: t.tenantId, name: t.name ?? t.tenantId, avatar: t.avatar ?? null, isAdmin: isAdmin(c) });
});

// ===== 管理者视图（跨租户，仅管理员）=====
app.get("/api/admin/overview", (c) => {
  if (!isAdmin(c)) return c.json({ error: localize("Access denied", "无权限") }, 403);
  return c.json({ tenants: tenantOverview() });
});
app.get("/api/admin/skills", (c) => {
  if (!isAdmin(c)) return c.json({ error: localize("Access denied", "无权限") }, 403);
  return c.json({ skills: allSkills() });
});
// ---- 技能市场：中心技能库 + 按租户安装（install = 在租户目录建指向库的软链）----
app.get("/api/admin/skillhub", (c) => {
  if (!isAdmin(c)) return c.json({ error: localize("Access denied", "无权限") }, 403);
  const tenant = c.req.query("tenant") || getTenantId(c);
  ensureDefaultInstall(tenant); // 同 /api/skillhub：首访即定型默认集，避免之后被补装冲掉
  return c.json({ tenant, hub: listHub(), installed: listInstalled(tenant) });
});
app.post("/api/admin/skillhub/install", async (c) => {
  if (!isAdmin(c)) return c.json({ error: localize("Access denied", "无权限") }, 403);
  const { tenant, name } = await c.req.json<{ tenant?: string; name?: string }>().catch(() => ({}) as any);
  if (!tenant || !name) return c.json({ error: localize("Both tenant and name are required", "缺 tenant 或 name") }, 400);
  try {
    installSkill(tenant, name);
  } catch (err) {
    return c.json({ error: errMsg(err) }, 400);
  }
  await reloadTenantSessions(tenant);
  return c.json({ ok: true, installed: listInstalled(tenant) });
});
app.post("/api/admin/skillhub/uninstall", async (c) => {
  if (!isAdmin(c)) return c.json({ error: localize("Access denied", "无权限") }, 403);
  const { tenant, name } = await c.req.json<{ tenant?: string; name?: string }>().catch(() => ({}) as any);
  if (!tenant || !name) return c.json({ error: localize("Both tenant and name are required", "缺 tenant 或 name") }, 400);
  try {
    uninstallSkill(tenant, name);
  } catch (err) {
    return c.json({ error: errMsg(err) }, 400);
  }
  await reloadTenantSessions(tenant);
  return c.json({ ok: true, installed: listInstalled(tenant) });
});
// 管理员改**系统/hub 技能**的三维标签（写 hub meta，全租户可见）
app.post("/api/admin/skillhub/tags", async (c) => {
  if (!isAdmin(c)) return c.json({ error: localize("Access denied", "无权限") }, 403);
  const body = await c.req.json<TagBody>().catch(() => ({}) as TagBody);
  if (!body.name) return c.json({ error: localize("A name is required", "缺 name") }, 400);
  try {
    setHubSkillTags(body.name, { category: body.category, genre: body.genre, angle: body.angle, av: body.av });
  } catch (err) {
    return c.json({ error: errMsg(err) }, 400);
  }
  return c.json({ ok: true });
});

app.get("/api/admin/sessions", (c) => {
  if (!isAdmin(c)) return c.json({ error: localize("Access denied", "无权限") }, 403);
  const tenant = c.req.query("tenant") || undefined;
  return c.json({ sessions: allSessions(tenant) });
});
app.get("/api/admin/session", (c) => {
  if (!isAdmin(c)) return c.json({ error: localize("Access denied", "无权限") }, 403);
  const tenant = c.req.query("tenant") ?? "";
  const file = c.req.query("file") ?? "";
  const detail = sessionDetail(tenant, file);
  if (!detail) return c.json({ error: localize("Conversation not found", "会话不存在") }, 404);
  return c.json(detail);
});

// workspace：统一返回 .pi(配置) + media(作品库) 的文件树；文本带内容，媒体带 url
app.get("/api/workspace", (c) => {
  const TEXT = new Set([".md", ".ts", ".js", ".mjs", ".json", ".txt", ".yaml", ".yml", ".toml", ".css", ".html"]);
  const IMG = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
  const VID = new Set([".mp4", ".webm", ".mov"]);
  const AUD = new Set([".wav", ".mp3", ".m4a"]);
  const MAX = 256 * 1024;
  type WF = { path: string; ext: string; kind: string; content?: string; url?: string; mtime: number };
  const out: WF[] = [];
  const walk = (rootAbs: string, media: boolean) => {
    let entries;
    try {
      entries = readdirSync(rootAbs, { recursive: true, withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isFile() || e.name.startsWith(".")) continue;
      const abs = join((e as any).parentPath ?? (e as any).path, e.name);
      const rel = relative(REPO_ROOT, abs).split(/[\\/]/).join("/");
      if (rel.split("/").includes("sessions")) continue;
      const ext = extname(e.name).toLowerCase();
      const st = statSync(abs);
      const f: WF = { path: rel, ext, kind: "file", mtime: st.mtimeMs };
      if (TEXT.has(ext)) {
        f.kind = "text";
        f.content = readFileSync(abs).subarray(0, MAX).toString("utf-8");
      } else if (IMG.has(ext)) f.kind = "image";
      else if (VID.has(ext)) f.kind = "video";
      else if (AUD.has(ext)) f.kind = "audio";
      else continue; // 跳过未知类型
      if (media) f.url = "/media/" + basename(rel); // 租户 media 经身份透传路由解析
      out.push(f);
    }
  };
  const tp = tenantPaths(getTenantId(c));
  // 技能不在这里展示：走左边栏「技能库」入口（/api/skillhub）
  walk(tp.media, true); // 本租户作品库
  out.sort((a, b) => a.path.localeCompare(b.path));
  return c.json({ files: out });
});

// .pi 文件夹预览（只读）：遍历 .pi 返回文件树 + 文本内容
app.get("/api/pi-files", (c) => {
  const root = join(REPO_ROOT, ".pi");
  const TEXT_EXT = new Set([
    ".md", ".ts", ".js", ".mjs", ".json", ".txt", ".yaml", ".yml", ".toml", ".css", ".html",
  ]);
  const MAX = 256 * 1024;
  try {
    const entries = readdirSync(root, { recursive: true, withFileTypes: true });
    const files = entries
      .filter((e) => e.isFile())
      .map((e) => {
        const abs = join((e as any).parentPath ?? (e as any).path, e.name);
        const rel = relative(REPO_ROOT, abs);
        if (rel.split(/[\\/]/).includes("sessions")) return null; // 跳过运行时会话
        const ext = extname(e.name).toLowerCase();
        const isText = TEXT_EXT.has(ext);
        let content = "";
        let truncated = false;
        if (isText) {
          const buf = readFileSync(abs);
          truncated = buf.length > MAX;
          content = buf.subarray(0, MAX).toString("utf-8");
        }
        return { path: rel, ext, isText, truncated, content };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => a.path.localeCompare(b.path));
    return c.json({ files });
  } catch (err) {
    return c.json({ files: [], error: errMsg(err) });
  }
});

// ===== 剧本库（面向商家）：按类目浏览/检索/推荐，与「技能与工具」是两类资产 =====

// 全部剧本 + 类目树（含 0 条的类目，当缺口看板）+ 该租户最近使用
app.get("/api/scripts", (c) => {
  const tenant = getTenantId(c);
  try {
    ensureDefaultInstall(tenant); // 与技能库同理：首访即定型，免得自建剧本被默认集冲掉
    // 按当前智能体后端的档位硬过滤：happyhorse→advanced 剧本，tianmu-video→budget 剧本
    const backend = c.req.query("backend");
    const scripts = listScripts(tenant, backend ? tierForBackend(backend) : undefined);
    return c.json({ scripts, tree: categoryTree(scripts), recent: recentScripts(tenant) });
  } catch (err) {
    return c.json({ scripts: [], tree: [], recent: [], error: errMsg(err) });
  }
});

// 类目缺口报表：匹配落空次数（多→少），供运营排铺量优先级
app.get("/api/scripts/misses", (c) => c.json({ misses: scriptMisses() }));

// 「为当前商品推荐」：确定性预筛，供选择弹层即时展示（不调模型，不产生费用）
app.post("/api/scripts/match", async (c) => {
  type MatchBody = { text?: string; categoryLevel1?: string; backend?: string };
  const body = await c.req.json<MatchBody>().catch(() => ({}) as MatchBody);
  const r = matchScripts(
    {
      text: body?.text ?? "",
      categoryLevel1: body?.categoryLevel1,
      limit: 5,
      tier: body?.backend ? tierForBackend(body.backend) : undefined,
    },
    getTenantId(c),
  );
  return c.json(r);
});

// 一条样片的分镜头脚本拆解表
app.get("/api/scripts/:name/storyboard", (c) => {
  const sb = getStoryboard(c.req.param("name"), c.req.query("sample") ?? "", getTenantId(c));
  if (!sb) return c.json({ error: localize("This sample has no storyboard yet", "该样片还没有分镜表") }, 404);
  return c.json({ storyboard: sb });
});

// 剧本库详情按界面语言展示，执行时单独读取技能原文。
app.get("/api/scripts/:name", (c) => {
  const name = c.req.param("name");
  const tenant = getTenantId(c);
  const preview = getScriptPreview(name, tenant);
  if (!preview) return c.json({ error: localize(`Script not found: ${name}`, `找不到剧本「${name}」`) }, 404);
  return c.json(preview);
});

// 剧本样片/封面：BlobStore 优先、本地兜底；Range 透传，状态码/头与本地一致。
app.get("/api/scripts/:name/asset/*", async (c) => {
  const prefix = `/api/scripts/${c.req.param("name")}/asset/`;
  const asset = decodeURIComponent(new URL(c.req.url).pathname.slice(prefix.length));
  const p = scriptAssetPath(c.req.param("name"), asset, getTenantId(c));
  if (!p) return c.json({ error: "not found" }, 404);
  const remote = await getAsset(repoRelKey(p), c.req.header("range"));
  if (remote) {
    const h: Record<string, string> = {
      "Content-Type": remote.contentType ?? "application/octet-stream",
      "Accept-Ranges": "bytes",
    };
    if (remote.contentLength != null) h["Content-Length"] = String(remote.contentLength);
    if (remote.contentRange) h["Content-Range"] = remote.contentRange;
    return new Response(Readable.toWeb(remote.body) as unknown as ReadableStream, {
      status: remote.status,
      headers: h,
    });
  }
  // serveFile 带 Accept-Ranges / Content-Length，<video> 靠这个才能起播与拖动
  return serveFile(c, p);
});

// ===== 技能库（租户自助）：预览 + 自己装/卸，只作用于当前登录租户 =====
app.get("/api/skillhub", (c) => {
  const tenant = getTenantId(c);
  try {
    // 首访即完成默认集初始化：否则「只开面板没聊过天」的新租户会看到全是未安装，
    // 等他手动挑几个再去聊天时 createAgentForType 才补装默认集，把他的选择冲掉。
    ensureDefaultInstall(tenant);
    // 剧本有自己的入口（剧本库），从这个面板摘掉，回归「能力技能 + 工具」的管理定位
    const scriptNames = new Set(listScripts(tenant).map((s) => s.name));
    return c.json({
      tenant,
      hub: listHub().filter((s) => !scriptNames.has(s.name)),
      installed: listInstalled(tenant).filter((s) => !scriptNames.has(s.name)),
    });
  } catch (err) {
    return c.json({ hub: [], installed: [], error: errMsg(err) });
  }
});

// ---- 工具库（租户自助）：目录 + 自己装/卸 ----
app.get("/api/toolhub", (c) => {
  const tenant = getTenantId(c);
  ensureDefaultTools(tenant); // 同技能：首访即定型默认集
  return c.json({ tenant, tools: listTools(tenant) });
});
app.post("/api/toolhub/:op{install|uninstall}", async (c) => {
  const tenant = getTenantId(c); // 只能操作自己，租户 id 不从 body 取
  const { name } = await c.req.json<{ name?: string }>().catch(() => ({}) as { name?: string });
  if (!name) return c.json({ error: localize("A name is required", "缺 name") }, 400);
  try {
    setToolEnabled(tenant, name, c.req.param("op") === "install");
  } catch (err) {
    return c.json({ error: errMsg(err) }, 400);
  }
  // 工具变更热生效：不用重建 session，改激活名单即可（下一轮对话生效）
  for (const entry of tenantSessions(tenant)) applyAgentTools(entry);
  return c.json({ ok: true, tools: listTools(tenant) });
});

// 单个技能的全部文件（含子目录）：技能不只有 SKILL.md，还可能带参考资料/附属文件
app.get("/api/skillhub/skill", (c) => {
  const name = c.req.query("name") ?? "";
  try {
    return c.json({ name, files: readSkillFiles(name, getTenantId(c)) });
  } catch (err) {
    return c.json({ name, files: [], error: errMsg(err) }, 400);
  }
});
type TagBody = { name?: string; category?: string[]; genre?: string[]; angle?: string[]; av?: string[] };

// 租户改**自己自建**技能的三维标签（写租户 meta）；系统/hub 技能会被底层拒（留给 admin 路由）
app.post("/api/skillhub/tags", async (c) => {
  const tenant = getTenantId(c);
  const body = await c.req.json<TagBody>().catch(() => ({}) as TagBody);
  if (!body.name) return c.json({ error: localize("A name is required", "缺 name") }, 400);
  try {
    setTenantSkillTags(tenant, body.name, { category: body.category, genre: body.genre, angle: body.angle, av: body.av });
  } catch (err) {
    return c.json({ error: errMsg(err) }, 400);
  }
  await reloadTenantSessions(tenant);
  return c.json({ ok: true, installed: listInstalled(tenant) });
});

// 「选商品」卡片：关键词搜索商品（含主图/图集/价格/属性）。租户身份透传，用其身份查。
app.get("/api/products", async (c) => {
  const keyword = c.req.query("keyword") ?? "";
  const limit = Math.min(24, Math.max(1, Number(c.req.query("limit") ?? 12) || 12));
  if (!keyword.trim()) return c.json({ products: [] });
  try {
    const products = await searchProducts(keyword.trim(), limit, { sessionId: `pick-${getTenantId(c)}` });
    return c.json({ products });
  } catch (err) {
    return c.json({ products: [], error: errMsg(err) });
  }
});

// 图片同源代理：把外部商品图取回本域，供前端 canvas 转 data URL（避免跨域 taint）。仅代理图片。
app.get("/api/proxy-image", async (c) => {
  const url = c.req.query("url") ?? "";
  if (!/^https?:\/\//i.test(url)) return c.notFound();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
    const type = r.headers.get("content-type") ?? "image/jpeg";
    if (!r.ok || !r.body || !type.startsWith("image/")) return c.notFound();
    return new Response(r.body, { headers: { "Content-Type": type, "Cache-Control": "max-age=300" } });
  } catch {
    return c.notFound();
  }
});

// 技能的视频示例：解析 meta.example → BlobStore 优先、本地兜底（与剧本库样片同一套取回）。
// 本地相对路径才走这里，http/-/media 前端直接用。
app.get("/api/skillhub/example", async (c) => {
  const name = c.req.query("name") ?? "";
  const fp = exampleLocalPath(name, getTenantId(c));
  if (!fp) return c.notFound();
  const remote = await getAsset(repoRelKey(fp), c.req.header("range"));
  if (remote) {
    const h: Record<string, string> = {
      "Content-Type": remote.contentType ?? "video/mp4",
      "Accept-Ranges": "bytes",
    };
    if (remote.contentLength != null) h["Content-Length"] = String(remote.contentLength);
    if (remote.contentRange) h["Content-Range"] = remote.contentRange;
    return new Response(Readable.toWeb(remote.body) as unknown as ReadableStream, {
      status: remote.status,
      headers: h,
    });
  }
  return serveFile(c, fp);
});
app.post("/api/skillhub/:op{install|uninstall}", async (c) => {
  const tenant = getTenantId(c); // 只能操作自己，租户 id 不从 body 取
  const { name } = await c.req.json<{ name?: string }>().catch(() => ({}) as { name?: string });
  if (!name) return c.json({ error: localize("A name is required", "缺 name") }, 400);
  try {
    if (c.req.param("op") === "install") installSkill(tenant, name);
    else uninstallSkill(tenant, name);
  } catch (err) {
    return c.json({ error: errMsg(err) }, 400);
  }
  await reloadTenantSessions(tenant);
  return c.json({ ok: true, installed: listInstalled(tenant) });
});

// 作品库：列出 media 目录里历史生成的所有素材（图片/视频/音频），新→旧
app.get("/api/assets", (c) => {
  const kindOf = (ext: string): "image" | "video" | "audio" | null => {
    if ([".mp4", ".webm", ".mov"].includes(ext)) return "video";
    if ([".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) return "image";
    if ([".wav", ".mp3", ".m4a"].includes(ext)) return "audio";
    return null;
  };
  try {
    const tenantMedia = tenantPaths(getTenantId(c)).media;
    const items = (existsSync(tenantMedia) ? readdirSync(tenantMedia) : [])
      .filter((n) => !n.startsWith("."))
      .map((name) => {
        const p = join(tenantMedia, name);
        const st = statSync(p);
        const kind = st.isFile() ? kindOf(extname(name).toLowerCase()) : null;
        return kind ? { name, url: `/media/${name}`, kind, mtime: st.mtimeMs, size: st.size } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.mtime - a.mtime);
    return c.json({ assets: items });
  } catch {
    return c.json({ assets: [] });
  }
});

// 上传参考视频 → 抽关键帧（供下次对话让 agent 拆解、设计 prompt 时参照）
app.post("/api/analyze-video", async (c) => {
  try {
    const body = await c.req.parseBody();
    const sessionId = String((body.sessionId as string) || "").trim();
    const file = body.file;
    if (!sessionId) return c.json({ error: localize("A session ID is required", "缺少 sessionId") }, 400);
    if (!(file instanceof File)) return c.json({ error: localize("A video file is required", "缺少视频文件") }, 400);
    if (file.size > MAX_VIDEO_BYTES) return c.json({ error: localize("The video must be 200 MB or smaller", "视频过大（≤200MB）") }, 413);

    const buf = Buffer.from(await file.arrayBuffer());
    const videoName = `refvideo_${randomUUID()}.mp4`;
    const tenantMedia = tenantPaths(getTenantId(c)).media;
    mkdirSync(tenantMedia, { recursive: true });
    const videoPath = join(tenantMedia, videoName);
    writeFileSync(videoPath, buf);

    // 只保存视频路径；抽帧+抽音+拆解由 analyze_video 工具在 agent 调用时完成
    pendingRefVideo.set(sessionId, { videoPath });

    return c.json({ ok: true, videoUrl: `/media/${videoName}` });
  } catch (err) {
    return c.json({ error: errMsg(err) }, 500);
  }
});

// 把 HTML 动画渲染成带音效的 mp4（无头录屏 + 按 HTML 内 sfx/BGM 时间线混音）
app.post("/api/render-html", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const html = typeof body?.html === "string" ? body.html : "";
    if (!html.trim()) return c.json({ error: localize("HTML content is required", "缺少 html") }, 400);
    const tl = parseHtmlAudioTimeline(html);
    const fileName = await renderHtmlToVideo({
      html,
      durationSec: typeof body?.duration === "number" ? body.duration : tl.durationSec,
      width: typeof body?.width === "number" ? body.width : undefined,
      height: typeof body?.height === "number" ? body.height : undefined,
      bgmPath: tl.bgmPath,
      sfx: tl.sfx,
      outDir: tenantPaths(getTenantId(c)).media,
    });
    return c.json({ ok: true, videoUrl: `/media/${fileName}`, duration: tl.durationSec, sfxCount: tl.sfx.length });
  } catch (err) {
    return c.json({ error: errMsg(err) }, 500);
  }
});

// 可用 agent 列表
// ===== 智能体：内置默认体 + 租户自建体（文件维护在租户目录）=====
app.get("/api/agents", (c) => {
  const tenant = getTenantId(c);
  ensureDefaultInstall(tenant); // 让新租户第一次进来就有技能/工具可选
  ensureDefaultTools(tenant);
  return c.json({ agents: listAgents(tenant) });
});
/**
 * 可选 agentic 模型：下拉候选 + 当前全局默认。
 * 候选表只是**建议**，不是白名单——界面允许填任意规格串，由 POST /api/agents 现场解析校验。
 */
app.get("/api/models", (c) =>
  c.json({
    models: MODEL_OPTIONS,
    default: (process.env.AGENT_MODEL ?? DEFAULT_MODEL_SPEC).trim(),
    thinkingLevels: THINKING_LEVELS,
    temperatureRange: { min: TEMPERATURE_MIN, max: TEMPERATURE_MAX },
    defaultThinking: DEFAULT_THINKING,
  }),
);

/** 更新本工作区已有智能体的配置。 */
app.post("/api/agents", async (c) => {
  const tenant = getTenantId(c);
  type AgentBody = {
    id?: string;
    label?: string;
    systemPrompt?: string;
    skills?: string[] | null;
    tools?: string[] | null;
    videoBackend?: string;
    model?: string;
    thinkingLevel?: string;
    /** 空/非法 = 不设，请求里不带 temperature，用服务端默认 */
    temperature?: number | string | null;
  };
  const body = await c.req.json<AgentBody>().catch(() => ({}) as AgentBody);
  if (!body.id) return c.json({ error: localize("An agent ID is required", "缺少智能体 id") }, 400);
  try {
    // 模型规格串**保存前先解析一次**：填错了要在这里当场报错，
    // 而不是等用户去聊天时看到一句莫名其妙的"网络错误"。
    const spec = body.model?.trim();
    // 解析一次拿 warning：拼错的 id 不会抛错、只会警告（见 agent.resolveModelSpecDetailed），
    // 所以把它回给前端提示，而不是假装校验通过
    const modelWarning = spec ? resolveModelSpecDetailed(await getServices(), spec).warning : undefined;
    const def = saveAgent(tenant, {
      id: body.id,
      label: body.label ?? "",
      systemPrompt: body.systemPrompt,
      skills: body.skills,
      tools: body.tools,
      videoBackend: body.videoBackend,
      model: body.model,
      thinkingLevel: body.thinkingLevel,
      temperature: normTemperature(body.temperature),
    });
    // 改的是在线会话所用的那个智能体 → 让它立刻按新定义走
    await reloadTenantSessions(tenant);
    return c.json({ ok: true, agent: def, agents: listAgents(tenant), modelWarning });
  } catch (err) {
    return c.json({ error: errMsg(err) }, 400);
  }
});


// 断线恢复：拉本会话已落盘的事件轨迹（按 turn 分组）。仅限调用者自己租户（用 getTenantId，
// 不走 admin 权限、不跨租户）；sessionId 在 readTurns 内做安全字符校验防穿越。
app.get("/api/session/:id/events", (c) => {
  const tenantId = getTenantId(c);
  const sessionId = c.req.param("id");
  return c.json({ turns: readTurns(tenantId, sessionId) });
});

/**
 * 断线**重新挂载**：先回放已落盘的记录，再把该会话后续的实时记录继续推给浏览器，
 * 直到那一轮结束（done/error）或客户端断开。
 *
 * 为什么要它：客户端断开不会中止 turn（服务端继续跑完落盘），但此前浏览器只有
 * `/events` 这一条「一次性快照」通道——刷新后只能拿到拉取那一刻的内容，之后新产生的
 * 事件不会自己过来，看起来就像「断了」。
 *
 * 竞态处理：先订阅、再读文件，实时记录按 seq 去重后补发；否则「读完文件」到「挂上订阅」
 * 之间产生的事件会丢。
 */
app.get("/api/session/:id/attach", (c) => {
  const tenantId = getTenantId(c);
  const sessionId = c.req.param("id");

  return streamSSE(c, async (stream) => {
    const pending: Array<{ seq: number; rec: LogRecord }> = [];
    let replayed = -1; // 已回放到的最大 seq
    let live = false; // 文件回放完毕，转入实时透传
    let closed = false;
    // 串行化写入：订阅回调是同步触发的，若 fire-and-forget 直接 finish()，
    // 最后那条 done 可能还没冲刷出去流就关了 —— 前端就永远等不到「这轮结束」。
    let chain: Promise<unknown> = Promise.resolve();
    const write = (obj: unknown): Promise<unknown> => {
      chain = chain.then(() => stream.writeSSE({ data: JSON.stringify(obj) })).catch(() => undefined);
      return chain;
    };

    let finish: () => void = () => (closed = true);
    const done = new Promise<void>((resolve) => {
      finish = () => {
        if (closed) return;
        closed = true;
        resolve();
      };
    });
    stream.onAbort(finish);

    /** 该记录是否意味着这一轮结束（done 与 error 都落盘，见 /api/chat 的 enqueue） */
    const isTurnEnd = (rec: LogRecord): boolean => {
      if (rec.t !== "ev") return false;
      const type = (rec.data as { type?: string })?.type;
      return type === "done" || type === "error";
    };

    const unsubscribe = subscribeSession(tenantId, sessionId, (seq, rec) => {
      if (!live) {
        pending.push({ seq, rec }); // 回放期间先攒着，回放完按 seq 去重补发
        return;
      }
      if (seq <= replayed) return;
      replayed = seq;
      void write(rec).then(() => {
        if (isTurnEnd(rec)) finish(); // 写出去了才收流，别把收尾事件吞掉
      });
    });

    const heartbeat = setInterval(() => void write({ t: "ping" }), 15000);

    try {
      // ① 回放已落盘（下标即 seq）
      const records = readRecords(tenantId, sessionId);
      for (let i = 0; i < records.length; i++) {
        await write(records[i]);
        replayed = i;
      }
      // ② 补发回放期间到达的实时记录
      live = true;
      let ended = false;
      for (const { seq, rec } of pending) {
        if (seq <= replayed) continue;
        replayed = seq;
        await write(rec);
        if (isTurnEnd(rec)) ended = true;
      }
      if (ended) return; // 补发里已经包含这轮的收尾
      // ③ 没有正在跑的 turn → 告诉前端「到此为止」，不必把连接吊着
      if (!isTurnInFlight(tenantId, sessionId)) {
        await write({ t: "end", live: false });
        return;
      }
      await write({ t: "live" }); // 前端据此显示「服务端仍在生成」
      await done; // ④ 挂着，实时记录由订阅回调直接写出
    } finally {
      clearInterval(heartbeat);
      unsubscribe();
      await chain; // 等排队中的写入冲刷完再关流
    }
  });
});

// 对话 —— SSE 流式
app.post("/api/chat", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const message: string = body?.message ?? "";
  const imageDataUrl: string | undefined =
    typeof body?.imageDataUrl === "string" ? body.imageDataUrl : undefined;
  // 用户在输入框选定的剧本（跟随本条消息，用完即走；不选则由 pick_script 智能匹配）
  const scriptId: string | undefined =
    typeof body?.scriptId === "string" && body.scriptId.trim() ? body.scriptId.trim() : undefined;
  const history: Array<{ role: string; text: string }> = Array.isArray(body?.history)
    ? body.history
    : [];
  let sessionId: string = body?.sessionId || randomUUID();
  if (!message.trim() && !imageDataUrl) return c.json({ error: localize("Enter a message or attach an image", "message 不能为空") }, 400);
  if (imageDataUrl && imageDataUrl.length > MAX_IMAGE_CHARS) {
    return c.json({ error: localize("Compress the product image before uploading. A longest edge of 1080 pixels or less is recommended.", "商品图过大，请压缩后再上传（建议长边≤1080）") }, 413);
  }

  const tenantId = getTenantId(c);

  // 命中已有会话直接用；否则冷启动创建（可能是新会话或服务重启后）
  let entry = sessions.get(sessionId);
  let cold = false;
  if (!entry) {
    // agentId 用哪个智能体；老客户端传的是 agentType，一并兼容
    const agentId: string | undefined =
      typeof body?.agentId === "string"
        ? body.agentId
        : typeof body?.agentType === "string"
          ? body.agentType
          : undefined;
    try {
      entry = await createAgentSessionFor({ sessionId, agentId, tenantId });
      sessions.set(sessionId, entry);
      cold = true;
    } catch (err) {
      return c.json({ error: errMsg(err) }, 500);
    }
  }
  entry.ctx.tenantId = tenantId;
  const { session: activeSession, ctx } = entry;

  // 视频后端由智能体决定（对话框上方下拉已去除）：happyhorse 版 vs tianmu-video 版
  const agentDef = getAgent(tenantId, ctx.agentId);
  if (agentDef.videoBackend) ctx.videoBackend = agentDef.videoBackend;

  // 商品图（aigc 场景）：存入 ctx 供生成后端作首帧 + 作为视觉附件进入 LLM 上下文
  const images: ImageContent[] = [];
  let base = message.trim();
  if (imageDataUrl) {
    ctx.productImageDataUrl = imageDataUrl;
    const ic = dataUrlToImageContent(imageDataUrl);
    if (ic) images.push(ic);
    base =
      (base || "请根据这张商品图制作带货短视频。") +
      "\n\n[系统提示] 用户上传的商品图见随附图片，请仔细观察其款式/颜色/材质/印花/版型/logo，" +
      "并在【商品·最高优先级一致性】部分基于你看到的实际商品外观，强调全片严格保持一致。";
  }

  // 参考视频的拆解已移交 analyze_video 工具（agent 显式调用），此处不再注入。

  // 当前视频后端/模型名注入上下文——video-generation 技能据此按模型差异(§6)设计 prompt。
  // 按「该智能体是否真的有生成视频的工具」决定注不注，纯购物类的自建智能体不必看这段。
  let backendHint = "";
  const activeTools = new Set(activeSession.getActiveToolNames?.() ?? []);
  if (activeTools.has("generate_video") || activeTools.has("execute_workflow")) {
    const vb = describeVideoBackend(ctx.videoBackend);
    backendHint = `\n\n[系统提示] 当前视频生成后端/模型：${vb.label}。${vb.note}`;
  }

  // 冷会话且带历史 → 一次性注入"对话回顾"恢复上下文
  // ── 剧本注入 ──
  // 用户指定了剧本 → 把 SKILL.md 全文放进本轮，模型无需（也不该）再自选；
  // 没指定 → 给一份预筛候选清单，让它调 pick_script 挑一条，匹配结果才以回执卡露出。
  let scriptHint = "";
  let pinnedScript: { name: string; title: string; beats: unknown; category: string[]; duration: number } | undefined;
  if (scriptId) {
    const meta = getScript(scriptId, tenantId);
    const scriptBody = readScriptBody(scriptId, tenantId);
    if (meta && scriptBody) {
      recordScriptUse(tenantId, meta.name);
      ctx.pickedScript = { name: meta.name, title: meta.title };
      pinnedScript = { name: meta.name, title: meta.title, beats: meta.beats, category: meta.category, duration: meta.duration };
      scriptHint = inEnglish()
        ? `\n\nThe user selected ${meta.title} (${meta.name}). Follow the script below. Use the actual product in place of placeholders, keep its shot timing and audiovisual constraints, and skip pick_script and the category fallback.\n\n${scriptBody}`
        : `\n\n[系统提示] 用户已在剧本库中**指定**本次使用的剧本「${meta.title}」（${meta.name}）。` +
        `不要调用 pick_script，也不要改用别的范式。以下是该剧本全文，本次创作严格照此执行：\n\n` +
        `${scriptBody}\n\n` +
        `[执行要求] 分镜时间轴、运镜、口播语气、首帧策略、品类红线全部以上文为准；` +
        `商品相关的占位符用本次商品的实际信息替换。` +
        `\n[跳过] 已有剧本，**不要再读 .pi/references/category/ 下的类目策略文件**（重叠且可能冲突）。`;
    }
  } else if (activeTools.has("pick_script") && !ctx.pickedScript) {
    // 本会话还没定剧本才注入候选：定了之后再铺一遍是纯浪费，也会诱导模型反复改选。
    // 只在当前智能体档位内匹配（happyhorse→advanced，tianmu-video→budget）。
    const tier = tierForBackend(ctx.videoBackend);
    const scripts = listScripts(tenantId, tier);
    if (scripts.length) {
      const matched = matchScripts({ text: base, limit: 6, tier }, tenantId).candidates;
      const picked = [...matched];
      for (const s of scripts) {
        if (picked.length >= 6) break;
        if (!picked.some((p) => p.script.name === s.name)) picked.push({ script: s, score: 0, reason: inEnglish() ? "No direct match" : "无明确命中" });
      }
      scriptHint = inEnglish()
        ? `\n\nFor a product video, call pick_script before drafting. Select the best fit from these candidates, or pass an empty name to use the general workflow. Give the selection reason in English.\n${renderCandidateList(picked)}`
        : `\n\n[系统提示] 用户未指定剧本。若本次是要做带货短视频，**先调用 pick_script** 从下列候选中选一条最贴合的，` +
        `取回剧本全文后再设计 prompt；候选都不贴切就传 name="" 回落通用范式。候选剧本：\n` +
        `${renderCandidateList(picked)}`;
    }
  }

  const preface = cold ? buildHistoryPreface(history) : "";
  const replyLanguage = inEnglish() ? "English" : "Chinese";
  const promptText = preface + base + backendHint + scriptHint +
    `\n[Interface language: ${replyLanguage}] Write user-facing replies, questions and options in ${replyLanguage}, unless the user requests another language. Follow the requested language for captions and narration independently.`;

  // 断线恢复：本轮开始先落一条分隔行（含用户输入），后续事件都归入这一轮
  logTurnStart(tenantId, sessionId, base, Date.now());
  // 置位「本会话有 turn 在跑」：断线后浏览器打 /attach 时据此决定是回放完就收工、还是挂上等实时事件
  markTurnInFlight(tenantId, sessionId, true);

  const res = streamSSE(c, async (stream) => {
    // 首帧回传 sessionId，便于前端复用会话
    await stream.writeSSE({ data: JSON.stringify({ type: "session", sessionId }) });

    // 串行化写入，保证事件顺序；同时把事件旁路落盘（供断线恢复重放）。
    // 过滤 ping（心跳）与 session（首帧）——恢复时无意义。落盘与浏览器是否在线无关：
    // 客户端断开后 turn 在后台跑完，事件仍继续 enqueue → 仍落盘（写 stream 部分因已 abort 跳过）。
    let aborted = false; // 客户端是否已断开（onAbort 置位）；置位后 enqueue 只落盘不写 stream
    let chain: Promise<unknown> = Promise.resolve();
    const enqueue = (data: unknown) => {
      const type = (data as { type?: string })?.type;
      // 落盘：ping/session 不落（恢复时无意义），其余一律落——断线后也继续，正是恢复内容的来源
      if (type !== "ping" && type !== "session") logEvent(tenantId, sessionId, data);
      // 写 SSE：客户端已断开则跳过（stream 已关，写了也是 no-op/reject）
      if (aborted) return;
      chain = chain
        .then(() => stream.writeSSE({ data: JSON.stringify(data) }))
        .catch(() => {});
    };

    // 用户显式指定剧本 → 先补一帧回执，让「已指定」和「自动匹配」在对话里长得一样。
    // 走 enqueue（而非直接 writeSSE）才能一并落盘，断线恢复时回执卡不会丢。
    if (pinnedScript) {
      enqueue({
        type: "script_matched",
        id: `pinned-${sessionId}`,
        script: { ...pinnedScript, matched: true, reason: inEnglish() ? "Selected in the script library" : "你在剧本库中指定了这条剧本", confidence: "high" },
      });
    }

    // 诊断日志（常驻）：定位"静默挂起"卡在哪一步（工具 / 模型 / compaction）
    const t0 = Date.now();
    const slog = (...a: unknown[]) =>
      console.log(`[chat ${sessionId.slice(0, 8)} +${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

    // 分阶段耗时：t0 正好是本轮起点。产出的 phase 事件与补到 tool_end 上的 ms 都会随
    // enqueue 落盘，断线重放拿到的数字与实时完全一致。
    const timing = new TurnTiming(t0);
    // 有的端点流式把 `<think>` 内联在正文增量里（非流式却分离成 reasoning_content），
    // 这里把它还原成 thinking 事件。跨 chunk 有状态，所以每轮一个实例。见 sse.ts 抬头。
    const think = new ThinkSplitter();

    const unsubscribe = activeSession.subscribe((event) => {
      const ev = event as any;
      switch (event.type) {
        case "tool_execution_start":
          slog("tool ▶", ev.toolName ?? ev.tool ?? ev.name ?? "?");
          break;
        case "tool_execution_end":
          slog("tool ✔", ev.toolName ?? ev.tool ?? ev.name ?? "?", ev.isError ? "(ERROR)" : "");
          break;
        case "compaction_start":
          slog("compaction ▶ 上下文压缩中…");
          break;
        case "compaction_end":
          slog("compaction ✔");
          break;
      }
      if (process.env.DEBUG_EVENTS) {
        const extra = event.type === "message_update" ? ":" + ev.assistantMessageEvent?.type : "";
        console.log("[event]", event.type + extra);
      }
      // 先收口上一阶段（补发 phase），再发本事件映射出的内容，顺序才符合时间线
      for (const pe of timing.onEvent(event as never)) enqueue(pe);
      for (const ce of think.map(event)) {
        if (ce.type === "tool_end") {
          ce.ms = timing.takeToolMs(ce.id);
          ce.atMs = Date.now() - t0; // 结束偏移：并行工具靠它才能画出真实的重叠区间
        }
        enqueue(ce);
      }
    });

    // SSE 心跳：turn 进行中每 15s 发一个 ping，防止长模型调用/生成间隙里代理按 idle 超时掐断连接
    // （前端 api.ts 会忽略未知事件类型；仅用于保活）。同时打一条日志 tick，便于看"是否仍活着但卡住"
    const heartbeat = setInterval(() => {
      slog("…仍在进行（心跳）");
      enqueue({ type: "ping" });
    }, 15000);

    stream.onAbort(() => {
      aborted = true;
      clearInterval(heartbeat);
      // 客户端断开（network error / 关页）时【不再 abort 正在跑的 turn】：
      // 否则会把"远端已在生成"的视频一起杀掉——轮询/下载被取消，远端生成了却没下载=白白丢失。
      // 让 turn 在后台跑完，事件继续【落盘】（供断线恢复：前端重连后拉 .events.jsonl 重放）。
      // 注意：这里【不】unsubscribe —— 取消订阅会切断 enqueue 的数据源，turn 虽跑完但事件不再落盘，
      // 断线恢复就拿不到断线后生成的内容。订阅在 finally 里 turn 真正结束时才解除。
      // enqueue 内部对已断的 stream 写入是 no-op（aborted 后只落盘、不再 writeSSE）。
      // 下一次 prompt 的"会话忙"由 streamingBehavior:"followUp" 排队处理，不依赖这里 abort；
      // 各 provider 调用自带超时，卡死也会自行结束，不会永久占用。
    });

    try {
      // 会话仍在生成时（中断竞态 / 视频上传自动发送等）：排队为 followUp，等当前 turn 跑完再处理，
      // 不再因 pi 的"agent is already processing"直接抛错
      const opts: { images?: ImageContent[]; streamingBehavior?: "followUp" } = {};
      if (images.length) opts.images = images;
      if (activeSession.isStreaming) opts.streamingBehavior = "followUp";
      slog(
        `prompt start${activeSession.isStreaming ? "（会话忙→followUp 排队，等上一轮结束）" : ""}${images.length ? " +图" : ""}`,
      );
      // 诊断：当前会话上下文里有多少条消息 / 多少张图 / 多少 token（图片是 token 大户）
      try {
        const msgs = (activeSession as any).messages ?? [];
        let imgCount = 0;
        for (const m of msgs) {
          const parts = Array.isArray(m?.content) ? m.content : [];
          for (const p of parts) {
            if (p?.type === "image" || p?.type === "image_url") imgCount++;
            else if (Array.isArray(p?.content))
              for (const q of p.content) if (q?.type === "image" || q?.type === "image_url") imgCount++;
          }
        }
        const u = (activeSession as any).getContextUsage?.();
        slog(
          `context: ${msgs.length} 消息 · ${imgCount} 图 · ${u?.tokens ?? "?"} tokens${u?.percent != null ? ` (${u.percent.toFixed(1)}% of ${u.contextWindow})` : ""}`,
        );
      } catch {
        /* 诊断失败不影响主流程 */
      }
      await activeSession.prompt(promptText, Object.keys(opts).length ? opts : undefined);
      slog("prompt done");
      // create_skill 写了新技能、或 manage_installs 装卸了技能/工具：本轮已结束，
      // 热重载 session 让改动立即可用（同一对话下一条消息生效）。
      if (ctx.pendingReload) {
        ctx.pendingReload = false;
        try {
          await activeSession.reload();
        } catch (e) {
          if (process.env.DEBUG_EVENTS) console.warn("[reload] 失败:", e);
        }
        // ⚠️ 必补：reload 会把全部 allowed 工具重激活（见上面 reloadTenantSessions 的注释），
        // 不收窄的话，装个技能就会把该租户卸掉的、以及不属于本智能体的工具一起开回来
        applyAgentTools(entry);
      }
      // 不再用 !aborted 守卫：enqueue 内部已在断线时只落盘不写流。
      // done/error 也落盘 → 断线恢复时前端能识别"这轮已结束"（而非仍在跑）。
      // 缓冲里可能还扣着「看着像标签前缀」的尾巴，无条件吐出去，不吞内容
      for (const ce of think.flush()) enqueue(ce);
      for (const pe of timing.finish()) enqueue(pe); // 收口最后一段，否则末段没有耗时
      enqueue({ type: "done", ms: Date.now() - t0 });
    } catch (err) {
      slog("prompt ERROR:", errMsg(err));
      for (const ce of think.flush()) enqueue(ce); // 出错也要把缓冲交出去
      for (const pe of timing.finish()) enqueue(pe);
      enqueue({ type: "error", message: errMsg(err) });
    } finally {
      clearInterval(heartbeat);
      await chain;
      unsubscribe();
      // 清位要放在 done/error 都已 enqueue 之后：attach 端据此判断「还要不要挂着等」
      markTurnInFlight(tenantId, sessionId, false);
    }
  });

  // 提示前置代理不要缓冲本 SSE 响应，事件（含 15s 心跳）实时透传。
  // 标准做法、无害；hono streamSSE 不会设这两个头，故在返回的 Response 上补。
  // （no-transform 顺带让 express compression 类中间件跳过压缩；hono 内部会把 Cache-Control
  //   固定为 no-cache，这里尽力覆盖，不生效也无妨——真正修外网无回应的是 proxyAgent.ts。）
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", "no-cache, no-transform");
  headers.set("X-Accel-Buffering", "no");
  return new Response(res.body, { status: res.status, headers });
});

// ===== 静态资源 =====
// /media 走身份透传：先查「本租户」media，再回退「共享」media(sfx/bgm/内置素材)。
// 由此租户只能取到自己的作品或共享资产，取不到别租户文件。
app.use("/media/*", tenantMiddleware);
app.get("/media/*", (c) => {
  const rel = decodeURIComponent(c.req.path.replace(/^\/media\//, ""));
  const tenantMedia = tenantPaths(getTenantId(c)).media;
  const tryDirs = [tenantMedia, MEDIA_DIR]; // 租户优先，共享回退
  for (const base of tryDirs) {
    const fp = safeJoin(base, rel);
    if (fp && existsSync(fp) && statSync(fp).isFile()) return serveFile(c, fp);
  }
  return c.notFound();
});

// ===== 对话分享（公开只读）=====
// 注意前缀：/share-api/* 既不在 /api/* 也不在 /media/* 之下，因此**天然不过 tenantMiddleware**
// （见上面 121-123 行的挂载）。这样开放一条公开读路径，不用去动中间件、也不削弱其它路由。
// 三条都必须注册在下面的 SPA catch-all 之前，否则会被 /* 吞掉。

/** 建分享：在 /api/* 内 → 要鉴权。tenantId 只取自服务端身份上下文，绝不接受客户端传入 */
app.post("/api/share", async (c) => {
  const body = await c.req
    .json<{ sessionId?: string; title?: string; agentId?: string }>()
    .catch(() => ({}) as never);
  const sessionId = typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
  if (!sessionId) return c.json({ error: localize("A session ID is required", "缺 sessionId") }, 400);
  const tenantId = getTenantId(c);
  const turns = readTurns(tenantId, sessionId);
  if (!turns.length) return c.json({ error: localize("This conversation has no content to share yet", "这通对话还没有可分享的内容") }, 404);
  // agentId 优先取客户端传的：内存里的 sessions map 只有"本进程跑过"的会话，
  // 服务重启后分享历史会话会取不到、回落成第一个体，标签就错了。
  // 这个字段只用来选本租户内的展示名，不是权限边界，由客户端给是安全的。
  const agentDef = getAgent(tenantId, body?.agentId ?? sessions.get(sessionId)?.ctx.agentId);
  const token = createShare({
    tenantId,
    sessionId,
    title: (body?.title ?? "").trim() || turns[0]?.userText?.slice(0, 40) || "对话分享",
    agentLabel: agentDef?.label ?? "",
    turns,
  });
  return c.json({ token });
});

/**
 * 管理员版分享：可分享**任意租户**的会话（批跑轨迹就落在 batch-* 这类租户下，
 * 用不了 /api/share ——那条只认调用者自己的租户）。
 *
 * 目的是拿分享页当轨迹查看器：SharePage 复用 reduceEvent，与实时流同一个 reducer，
 * 商品卡/工具组/耗时条渲染零漂移，比管理页那份"role + 纯文本"好用得多。
 * ⚠️ 生成的是**公开只读链接**（token 可匿名访问），只在管理员手里，别往外发。
 */
app.post("/api/admin/share", async (c) => {
  if (!isAdmin(c)) return c.json({ error: localize("Access denied", "无权限") }, 403);
  const body = await c.req
    .json<{ tenant?: string; sessionId?: string; title?: string }>()
    .catch(() => ({}) as never);
  const tenantId = (body?.tenant ?? "").trim();
  const sessionId = (body?.sessionId ?? "").trim();
  if (!tenantId || !sessionId) return c.json({ error: localize("Both tenant and session ID are required", "缺 tenant 或 sessionId") }, 400);
  const turns = readTurns(tenantId, sessionId);
  if (!turns.length) {
    // 常见于：会话早于事件日志功能、或只有 pi 轨迹没有 .events.jsonl
    return c.json({ error: localize("This conversation has no event log (.events.jsonl) to share", "该会话没有事件日志（.events.jsonl），无法用分享页查看") }, 404);
  }
  const token = createShare({
    tenantId,
    sessionId,
    title: (body?.title ?? "").trim() || `${tenantId} · ${turns[0]?.userText?.slice(0, 30) ?? sessionId}`,
    agentLabel: "",
    turns,
  });
  return c.json({ token });
});

/** 读分享（公开、匿名）：只回对外字段，不回 tenantId/sessionId */
app.get("/share-api/:token", (c) => {
  const rec = readShare(c.req.param("token"));
  if (!rec) return c.json({ error: localize("This share link is invalid or has expired", "分享不存在或已失效") }, 404);
  return c.json(toPublic(rec));
});

/**
 * 分享页的媒体（公开、匿名）：租户从**分享记录**里取，不从身份取——
 * 这正是匿名访客能看到视频/图片的唯一办法（/media/* 那条路要鉴权、且按身份定位租户）。
 * 查找顺序与 /media/* 完全一致：本租户 media 优先、共享 media 回退；同样走 safeJoin 防穿越。
 */
app.get("/share-api/:token/media/*", (c) => {
  const rec = readShare(c.req.param("token"));
  if (!rec) return c.notFound();
  const rel = decodeURIComponent(c.req.path.replace(/^\/share-api\/[^/]+\/media\//, ""));
  for (const base of [tenantPaths(rec.tenantId).media, MEDIA_DIR]) {
    const fp = safeJoin(base, rel);
    if (fp && existsSync(fp) && statSync(fp).isFile()) return serveFile(c, fp); // serveFile 支持 Range，视频可拖进度
  }
  return c.notFound();
});

app.all("/api/*", (c) => c.notFound());

// 生产环境托管前端构建产物（dev 下前端跑在 Vite）
if (existsSync(WEB_DIST)) {
  app.get("/*", (c) => {
    const rel = decodeURIComponent(c.req.path.replace(/^\//, "")) || "index.html";
    let filePath = safeJoin(WEB_DIST, rel);
    if (!filePath || !existsSync(filePath) || !statSync(filePath).isFile()) {
      filePath = join(WEB_DIST, "index.html"); // SPA fallback
    }
    return serveFile(c, filePath);
  });
}

/** 记录异步异常，便于诊断工具或模型调用失败。 */
process.on("unhandledRejection", (reason) => {
  console.error("[server] 未处理的 Promise 拒绝（已兜住，不退出）:", reason instanceof Error ? reason.stack ?? reason.message : reason);
});
process.on("uncaughtException", (err) => {
  console.error("[server] 未捕获异常（已兜住，不退出）:", err?.stack ?? err);
});

// 启动前校验模型/鉴权，尽早暴露配置问题
getServices()
  .then((svc) =>
    console.log(`[server] 模型就绪: ${svc.model.provider}/${svc.model.id}`),
  )
  .catch((err) => console.error("[server] 模型初始化失败:", errMsg(err)));

// 导出给离线自检用：测试里 import 本模块拿到 app、直接 app.request(...) 打接口，
// 不必真监听端口——这样发布/订阅这类**进程内**状态（attach 的实时推送）才测得到。
export { app };

/**
 * 从内存里丢掉一个会话（batchRun 批跑用）。
 * `sessions` 只增不减：一条会话连同完整消息历史与图片都常驻，批量跑几十条带图 case 会吃掉数 GB。
 * 批跑每条结束即释放；服务端正常对话不调用它（用户随时可能回来续聊，丢了就得冷启动重建）。
 */
export function dropSession(sessionId: string): boolean {
  return sessions.delete(sessionId);
}

// TIANMU_NO_LISTEN=1 时只装配不监听（自检用）；正常启动照旧。
if (process.env.TIANMU_NO_LISTEN !== "1") {
  serve({ fetch: app.fetch, port: PORT, hostname: process.env.CONTAINER_LISTEN === "1" ? "0.0.0.0" : "127.0.0.1" }, (info) => {
    console.log(`[server] http://localhost:${info.port}  (media: ${MEDIA_DIR})`);
  });
}

// ===== helpers =====
function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 防目录穿越的 join */
function safeJoin(root: string, rel: string): string | null {
  const p = normalize(join(root, rel));
  return p.startsWith(root) ? p : null;
}

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".webp": "image/webp",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
};

/** 支持 Range 的文件响应（视频可拖动进度） */
function serveFile(c: any, filePath: string): Response {
  const stat = statSync(filePath);
  const type = MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";
  const range = c.req.header("range");

  if (range && /^bytes=/.test(range)) {
    const [startStr, endStr] = range.replace("bytes=", "").split("-");
    const start = Number(startStr) || 0;
    const end = endStr ? Number(endStr) : stat.size - 1;
    const chunkSize = end - start + 1;
    const nodeStream = createReadStream(filePath, { start, end });
    return new Response(Readable.toWeb(nodeStream) as unknown as ReadableStream, {
      status: 206,
      headers: {
        "Content-Type": type,
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Accept-Ranges": "bytes",
        "Content-Length": String(chunkSize),
      },
    });
  }

  const nodeStream = createReadStream(filePath);
  return new Response(Readable.toWeb(nodeStream) as unknown as ReadableStream, {
    status: 200,
    headers: {
      "Content-Type": type,
      "Accept-Ranges": "bytes",
      "Content-Length": String(stat.size),
    },
  });
}
