import { language, t as uiText } from "./locale";
/** 与后端 SSE 事件对齐（见 server/src/sse.ts + /api/chat 的 session 帧） */
export type ServerEvent =
  | { type: "session"; sessionId: string }
  | { type: "token"; text: string }
  | { type: "thinking"; text: string }
  // arg=气泡标题用的短标识；args=完整入参 JSON 文本（折叠展示）。见 server/src/sse.ts
  | { type: "tool_start"; id: string; tool: string; arg?: string; args?: string }
  | { type: "script"; id: string; prompt: string; params?: Record<string, unknown> }
  | {
      type: "progress";
      id: string;
      kind?: string;
      percent?: number;
      status?: string;
      message?: string;
      wfInit?: { nodes: WorkflowNodeSkeleton[] };
      wfNode?: WorkflowNodeUpdate;
    }
  | { type: "video"; id: string; localUrl: string; prompt?: string; params?: Record<string, unknown> }
  | { type: "image"; id: string; localUrl: string; prompt?: string }
  | { type: "audio"; id: string; localUrl: string }
  | { type: "products"; id: string; products: ProductItem[] }
  | { type: "script_matched"; id: string; script: MatchedScript }
  | { type: "tool_end"; id: string; isError: boolean; resultText?: string; ms?: number; atMs?: number }
  | { type: "error"; id?: string; message: string }
  /** 分阶段耗时（服务端算，随事件落盘，重放数字一致）；ttftMs 只给 text；atMs 是结束偏移，画时间条用 */
  | { type: "phase"; kind: "thinking" | "text"; ms: number; ttftMs?: number; atMs?: number }
  /** 一次**模型调用**的 token 账单（一轮可能多次，需累加）。与 server/src/sse.ts 的 ClientEvent 对齐 */
  | { type: "usage"; input: number; output: number; cacheRead?: number; reasoning?: number; total?: number }
  | { type: "done"; ms?: number };

/** 工作流节点骨架（execute_workflow 开始时一次性下发，含依赖 + 入参，供清单/依赖图/输入预览） */
export interface WorkflowNodeSkeleton {
  id: string;
  type: string;
  deps: string[];
  /** 该节点入参（prompt/text/引用等，无 base64），供预览 */
  input?: Record<string, unknown>;
}
/** 工作流单节点状态变更 */
export interface WorkflowNodeUpdate {
  id: string;
  type: string;
  status: "running" | "done" | "failed";
  message?: string;
  outputUrl?: string;
  outputKind?: "image" | "audio" | "video";
}

// ─────────── 剧本库 ───────────

/** 分镜时间轴的一段 */
export interface Beat {
  /** 时间区间，如 "0-3"、"11.4-15" */
  at: string;
  name: string;
  /** 时长（秒），时间轴按它分配宽度 */
  span: number;
}

/** 一条参考样片。同一条剧本常有多种拍法，样片不止一条 */
export interface Sample {
  file: string;
  label: string;
  url: string;
  /** 有没有配套的分镜表 */
  hasStoryboard: boolean;
  /** 手法列是否已标注（false = 只有自动跑出的机械骨架） */
  storyboardAnnotated: boolean;
}

/** 分镜头脚本拆解表的单个镜头 */
export interface Shot {
  no: number;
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
  action?: string;
  line?: string;
  speaker?: string;
  bgm?: string;
  still?: string;
  star?: boolean;
  note?: string;
}

export interface Storyboard {
  sample: string;
  meta: {
    duration: number; fps: number; width: number; height: number;
    shotCount: number; avgShot: number; cutMethod?: string;
  };
  annotated: boolean;
  scenes: { id: string; name: string; shootOrder?: number; note?: string }[];
  shots: Shot[];
  summary?: Record<string, string>;
}

/** 剧本 = 某类商品的最佳创作范式（磁盘上仍是技能，但走独立的加载与展示路径） */
export interface ScriptMeta {
  name: string;
  title: string;
  summary: string;
  description: string;
  /** [一级类目, 二级类目] */
  category: string[];
  categoryIds: string[];
  tags: string[];
  keywords: string[];
  duration: number;
  ratio: string;
  /** 出片路线，决定「拍摄成本」筛选 */
  pipeline: "image-to-video" | "html-motion";
  /** 档位：advanced（单次出片，强后端）/ budget（工作流版，弱后端） */
  tier?: "advanced" | "budget";
  beats: Beat[];
  /** 参考样片（0..n 条） */
  samples: Sample[];
  coverUrl?: string;
  origin: "hub" | "tenant";
  used: number;
}

export interface CategoryNode {
  id: string;
  name: string;
  count: number;
  children: { id: string; name: string; count: number }[];
}

/** 对话里的「已匹配剧本」回执（pick_script 工具或用户显式指定时下发） */
export interface MatchedScript {
  name: string;
  title: string;
  /** false = 候选都不贴切，已回落通用范式 */
  matched: boolean;
  reason: string;
  category?: string[];
  duration?: number;
  beats?: Beat[];
  confidence?: "high" | "medium" | "low";
  categoryHint?: string;
}

export interface ScriptMatchItem {
  script: ScriptMeta;
  score: number;
  reason: string;
}

/** 商品明细（search_products 返回，供商品卡渲染） */
export interface ProductItem {
  itemId: string;
  title: string;
  link?: string;
  mainImage?: string;
  images?: string[];
  price?: string;
  originalPrice?: string;
  attrs?: string;
  spec?: string;
  service?: string;
  goodRate?: string;
  /** 好评数（卡片展示用；reviews 是评价正文拼接，不是数量） */
  commentCount?: string;
  reviews?: string;
}

export interface ChatHandle {
  /** 中止本次请求 */
  abort: () => void;
}

export interface AssetItem {
  name: string;
  url: string;
  kind: "image" | "video" | "audio";
  mtime: number;
  size: number;
}

export interface Me {
  tenantId: string;
  name: string;
  avatar: string | null;
  isAdmin: boolean;
}

export interface AdminTenant {
  tenantId: string;
  skillCount: number;
  sessionCount: number;
  lastActive: number;
}
export interface AdminSkill {
  tenant: string;
  name: string;
  description: string;
}
/** 技能库里的一个技能（可被租户安装） */
export interface HubSkill {
  name: string;
  description: string;
}
/** custom 技能四维标签（都可空）：适用品类 / 内容体裁 / 卖点角度 / 视听语言 */
export interface SkillTags {
  category: string[]; // 适用品类
  genre: string[];    // 内容体裁
  angle: string[];    // 卖点角度
  av: string[];       // 视听语言
}
/** 某租户已安装项：linked=从库装的软链 / custom=租户自建 / broken=软链目标丢失 */
export interface InstalledSkill {
  name: string;
  kind: "linked" | "custom" | "broken";
  description?: string;
  /** 仅 custom-* 技能带 */
  tags?: SkillTags;
  /** 视频示例可播放地址（有维护才有） */
  exampleUrl?: string;
  target?: string;
}
/** 技能目录里的一个文件（技能可能含多个文件/子目录，不止 SKILL.md） */
export interface SkillFile {
  path: string;
  content?: string;
  size: number;
  truncated?: boolean;
}
/** 工具目录里的一项 + 当前租户是否已装 */
export interface ToolInfo {
  name: string;
  label: string;
  description: string;
  group: string;
  installed: boolean;
  /** 内置常驻、不可卸（read） */
  builtin?: boolean;
}
/** 智能体定义：内置默认体 + 租户自建体 */
export interface AgentDef {
  id: string;
  label: string;
  systemPrompt: string;
  /** null = 跟随租户已装的全部 */
  skills: string[] | null;
  tools: string[] | null;
  /** 该体默认视频后端（决定出片模型 + 剧本库档位） */
  videoBackend?: string;
  /** 该体的 agentic 模型规格串；空 = 跟随全局 AGENT_MODEL */
  model?: string;
  /** 思考档位 off/minimal/low/medium/high/xhigh；空 = 默认 medium */
  thinkingLevel?: string;
  /** 采样温度 0~2；**空 = 不设**，请求里不带这个字段、用服务端默认。0 是合法值不是空 */
  temperature?: number;
  builtin?: boolean;
  /**
   * 该内置体已被本租户的覆盖文件接管（服务端算出来的，不落盘）。
   * 为 true 时改仓库里的 `.pi/agenthub/<id>/system.md` 对本租户**不生效**。
   */
  shadowed?: boolean;
}

export interface ModelOption {
  id: string;
  label: string;
  note: string;
}

/** 可选 agentic 模型（下拉候选 + 当前全局默认）。候选非白名单，也可自填规格串 */
export async function fetchModels(): Promise<{
  models: ModelOption[];
  default: string;
  thinkingLevels: string[];
  defaultThinking: string;
}> {
  const res = await apiFetch(withBase("/api/models"));
  const data = await res.json().catch(() => ({}));
  return {
    models: data.models ?? [],
    default: data.default ?? "",
    thinkingLevels: data.thinkingLevels ?? [],
    defaultThinking: data.defaultThinking ?? "medium",
  };
}
export interface AdminSessionMeta {
  tenant: string;
  file: string;
  sessionId: string;
  mtime: number;
  model: string;
  msgCount: number;
  preview: string;
}
export interface AdminSessionDetail {
  tenant: string;
  sessionId: string;
  model: string;
  systemPrompt?: string;
  messages: Array<{ role: string; text: string; tools: string[] }>;
}

/**
 * 把「根路径」资源（/api、/media 等）补上 Vite base 前缀，使其在
 * 子路径代理（如 code-server 的 /absproxy/<port>/）下也能正确解析。
 * - 直接放行已是绝对地址/data:/blob: 的 URL（外部商品图、上传 data URL 等）。
 * - base 为 "/"（本地/SSH 直连）时为无操作。
 */
const RAW_BASE = (import.meta.env.BASE_URL || "/").replace(/\/$/, "");
function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("Accept-Language", language());
  return fetch(url, { ...init, headers });
}

export function withBase(u?: string | null): string {
  if (!u) return u ?? "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith("//")) return u; // http(s):/data:/blob: 等
  return u.startsWith("/") ? RAW_BASE + u : u;
}

/**
 * 把模型生成的 HTML 里的**根绝对** `/media/xxx` 补上 Vite base 前缀，
 * 使其在子路径代理（code-server `/absproxy/<port>/`）下也能经 vite 代理命中后端。
 * 直连（base="/"）时为无操作。边界字符（引号/括号/=/空白）打头，避免误伤
 * 已带前缀的 `/absproxy/5173/media`（其前是数字，不匹配）。
 */
export function withHtmlMediaBase(html: string): string {
  if (!RAW_BASE) return html;
  return html.replace(/(["'(=\s])\/media\//g, (_m, p1) => `${p1}${RAW_BASE}/media/`);
}

/** 归一化服务端事件里携带的媒体 URL（localUrl），使其带上 base 前缀 */
export function normalizeEventUrls(ev: ServerEvent): ServerEvent {
  if (ev && (ev.type === "video" || ev.type === "image" || ev.type === "audio")) {
    return { ...ev, localUrl: withBase(ev.localUrl) };
  }
  // 工作流节点缩略图地址同样补 base 前缀
  if (ev && ev.type === "progress" && ev.wfNode?.outputUrl) {
    return { ...ev, wfNode: { ...ev.wfNode, outputUrl: withBase(ev.wfNode.outputUrl) } };
  }
  return ev;
}

/** 断线恢复用：一轮已落盘的事件轨迹 */
export interface RecoveredTurn {
  userText: string;
  ts: number;
  events: ServerEvent[];
}

/** 把当前会话分享出去，返回可直接给别人的完整链接（公开只读、不分租户） */
export async function createShare(sessionId: string, title?: string, agentId?: string): Promise<string> {
  const res = await apiFetch(withBase("/api/share"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, title, agentId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.token) throw new Error(data?.error ?? uiText("分享失败"));
  // hash 路由：不经服务端，dev 与生产、以及子路径部署都不用额外配置
  return `${location.origin}${RAW_BASE}/#/s/${data.token}`;
}

export interface SharedConv {
  title: string;
  agentLabel: string;
  createdAt: number;
  turns: RecoveredTurn[];
}

/**
 * 拉一份公开分享（匿名可用）。
 * 媒体 URL 必须改写到 **token 作用域**的公开路径：轨迹里存的是 `/media/<名字>`，
 * 而那条路要鉴权、且按身份定位租户——匿名访客直接打会 401/404。
 */
export async function fetchShare(token: string): Promise<SharedConv | null> {
  const res = await apiFetch(withBase(`/share-api/${encodeURIComponent(token)}`));
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  if (!data?.turns) return null;
  const toShareMedia = (u?: string) =>
    u && u.startsWith("/media/") ? withBase(`/share-api/${token}${u}`) : withBase(u);
  const fix = (ev: ServerEvent): ServerEvent => {
    if (ev && (ev.type === "video" || ev.type === "image" || ev.type === "audio")) {
      return { ...ev, localUrl: toShareMedia(ev.localUrl) };
    }
    if (ev && ev.type === "progress" && ev.wfNode?.outputUrl) {
      return { ...ev, wfNode: { ...ev.wfNode, outputUrl: toShareMedia(ev.wfNode.outputUrl) } };
    }
    return ev;
  };
  return {
    ...(data as SharedConv),
    turns: (data.turns as RecoveredTurn[]).map((t) => ({ ...t, events: (t.events ?? []).map(fix) })),
  };
}

/**
 * 拉取某会话服务端落盘的事件轨迹（按 turn 分组）。
 * 用于断线（network error）后补全被中断的那一轮 —— 服务端 turn 不因客户端断开而中止，
 * 仍在后台跑完并落盘，这里拉回后用与实时流相同的 reducer 重放。媒体 URL 已带 base 前缀。
 */
export async function fetchSessionEvents(sessionId: string): Promise<RecoveredTurn[]> {
  const res = await apiFetch(withBase(`/api/session/${encodeURIComponent(sessionId)}/events`));
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  const turns = (data.turns ?? []) as RecoveredTurn[];
  return turns.map((t) => ({ ...t, events: (t.events ?? []).map(normalizeEventUrls) }));
}

/** attach 流推给浏览器的记录：轮次分隔 / 事件 / 状态帧 */
export type AttachRecord =
  | { t: "turn"; userText: string; ts: number }
  | { t: "ev"; data: ServerEvent }
  | { t: "live" } // 回放完毕，且服务端那一轮仍在跑 → 后面还会有实时事件
  | { t: "end"; live: false } // 回放完毕，服务端没有在跑的 turn
  | { t: "ping" };

/**
 * **重新挂载**到某会话：先收到已落盘记录的回放，随后（若那轮仍在跑）继续收到实时事件，
 * 直到该轮结束或调用返回的 abort。
 *
 * 与 `fetchSessionEvents` 的区别：那个是一次性快照，拉完就没了——刷新时若服务端还在生成，
 * 后续内容不会自己过来；这个会把连接挂着继续推。
 */
export function attachSession(
  sessionId: string,
  onRecord: (rec: AttachRecord) => void,
  onDone: (err?: Error) => void,
): { abort: () => void } {
  const controller = new AbortController();
  (async () => {
    const res = await apiFetch(withBase(`/api/session/${encodeURIComponent(sessionId)}/attach`), {
      signal: controller.signal,
    });
    if (!res.ok || !res.body) throw new Error(`${uiText("挂载失败 (")}${res.status})`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) !== -1) {
        const chunk = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLines = chunk
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart());
        if (!dataLines.length) continue;
        try {
          const rec = JSON.parse(dataLines.join("\n")) as AttachRecord;
          if (rec.t === "ping") continue;
          if (rec.t === "ev") rec.data = normalizeEventUrls(rec.data);
          onRecord(rec);
        } catch {
          /* 忽略非 JSON */
        }
      }
    }
  })()
    .then(() => onDone())
    .catch((e: unknown) => {
      if (controller.signal.aborted) return onDone();
      onDone(e instanceof Error ? e : new Error(String(e)));
    });
  return { abort: () => controller.abort() };
}

export const adminApi = {
  overview: async (): Promise<AdminTenant[]> =>
    (await (await apiFetch(withBase("/api/admin/overview"))).json().catch(() => ({}))).tenants ?? [],
  skills: async (): Promise<AdminSkill[]> =>
    (await (await apiFetch(withBase("/api/admin/skills"))).json().catch(() => ({}))).skills ?? [],
  sessions: async (tenant?: string): Promise<AdminSessionMeta[]> =>
    (await (await apiFetch(withBase(`/api/admin/sessions${tenant ? `?tenant=${encodeURIComponent(tenant)}` : ""}`))).json().catch(() => ({})))
      .sessions ?? [],
  session: async (tenant: string, file: string): Promise<AdminSessionDetail | null> => {
    const res = await apiFetch(withBase(`/api/admin/session?tenant=${encodeURIComponent(tenant)}&file=${encodeURIComponent(file)}`));
    return res.ok ? await res.json() : null;
  },

  /**
   * 把任意租户的某个会话做成分享链接，用分享页当轨迹查看器
   * （分享页和实时流共用 reduceEvent，商品卡/工具组/耗时条渲染一致）。
   * ⚠️ 返回的是**公开只读**链接。
   */
  share: async (tenant: string, sessionId: string, title?: string): Promise<string> => {
    const res = await apiFetch(withBase("/api/admin/share"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant, sessionId, title }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? uiText("生成预览失败"));
    return data.token as string;
  },

  /** 技能市场：库里全部技能 + 该租户已安装项 */
  skillhub: async (tenant: string): Promise<{ hub: HubSkill[]; installed: InstalledSkill[] }> => {
    const res = await apiFetch(withBase(`/api/admin/skillhub?tenant=${encodeURIComponent(tenant)}`));
    const data = res.ok ? await res.json().catch(() => ({})) : {};
    return { hub: data.hub ?? [], installed: data.installed ?? [] };
  },
  /** 装/卸一个技能，返回该租户最新安装态；失败抛错（错误文案直接展示给管理员） */
  setInstalled: async (tenant: string, name: string, install: boolean): Promise<InstalledSkill[]> => {
    const res = await apiFetch(withBase(`/api/admin/skillhub/${install ? "install" : "uninstall"}`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant, name }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `${install ? uiText("安装") : uiText("卸载")}${uiText("失败")}`);
    return data.installed ?? [];
  },
};

/** 「选商品」：关键词搜索商品，返回结构化明细（含主图/图集/价格/属性） */
export async function searchProducts(keyword: string, limit = 12): Promise<ProductItem[]> {
  const res = await apiFetch(withBase(`/api/products?keyword=${encodeURIComponent(keyword)}&limit=${limit}`));
  const data = res.ok ? await res.json().catch(() => ({})) : {};
  if (data.error && !(data.products ?? []).length) throw new Error(data.error);
  return (data.products ?? []) as ProductItem[];
}

/** 外部图片同源代理地址（供 canvas 转 data URL 用） */
export function proxyImage(url: string): string {
  return withBase(`/api/proxy-image?url=${encodeURIComponent(url)}`);
}

/** 当前登录租户信息（身份透传解析出的 username/中文名/头像） */
export async function fetchMe(): Promise<Me | null> {
  const res = await apiFetch(withBase("/api/me"));
  if (!res.ok) return null;
  const me = (await res.json().catch(() => null)) as Me | null;
  if (me && me.avatar) me.avatar = withBase(me.avatar);
  return me;
}

/** 拉取作品库（media 目录里所有历史生成素材，新→旧） */
export async function fetchAssets(): Promise<AssetItem[]> {
  const res = await apiFetch(withBase("/api/assets"));
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({ assets: [] }));
  return ((data.assets ?? []) as AssetItem[]).map((a) => ({ ...a, url: withBase(a.url) }));
}

/** 上传参考视频，后端抽关键帧供下次对话拆解参照 */
export async function analyzeVideo(
  sessionId: string,
  file: File,
): Promise<{ frameCount?: number; videoUrl?: string; error?: string }> {
  const fd = new FormData();
  fd.append("sessionId", sessionId);
  fd.append("file", file);
  const res = await apiFetch(withBase("/api/analyze-video"), { method: "POST", body: fd });
  const out = await res.json().catch(() => ({ error: uiText("上传失败") }));
  if (out && out.videoUrl) out.videoUrl = withBase(out.videoUrl);
  return out;
}

/** 把一段 HTML 动画渲染成带音效的 mp4（服务端无头录屏+混音） */
export async function renderHtml(
  html: string,
): Promise<{ videoUrl?: string; duration?: number; sfxCount?: number; error?: string }> {
  const res = await apiFetch(withBase("/api/render-html"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ html }),
  });
  const out = await res.json().catch(() => ({ error: uiText("渲染请求失败") }));
  if (out && out.videoUrl) out.videoUrl = withBase(out.videoUrl);
  return out;
}

export interface WorkspaceFile {
  path: string;
  ext: string;
  kind: "text" | "image" | "video" | "audio" | "file";
  content?: string;
  url?: string;
  mtime: number;
}

/** 拉取 workspace 文件树（.pi 配置 + media 作品库） */
export async function fetchWorkspace(): Promise<WorkspaceFile[]> {
  const res = await apiFetch(withBase("/api/workspace"));
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({ files: [] }));
  return ((data.files ?? []) as WorkspaceFile[]).map((f) =>
    f.url ? { ...f, url: withBase(f.url) } : f,
  );
}

/** 技能库（当前租户自助）：库里全部 + 自己已装的 */
export async function fetchSkillHub(): Promise<{ hub: HubSkill[]; installed: InstalledSkill[] }> {
  const res = await apiFetch(withBase("/api/skillhub"));
  const data = res.ok ? await res.json().catch(() => ({})) : {};
  return { hub: data.hub ?? [], installed: data.installed ?? [] };
}

/** 租户改**自己自建**技能的三维标签（写租户 meta），返回最新已装列表 */
export async function setSkillTags(
  name: string,
  tags: SkillTags,
): Promise<InstalledSkill[]> {
  const res = await apiFetch(withBase("/api/skillhub/tags"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, ...tags }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? uiText("保存标签失败"));
  return data.installed ?? [];
}

/** 管理员改**系统/hub 技能**的三维标签（写 hub meta，全租户可见） */
export async function adminSetSkillTags(
  name: string,
  tags: SkillTags,
): Promise<void> {
  const res = await apiFetch(withBase("/api/admin/skillhub/tags"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, ...tags }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? uiText("保存标签失败"));
}

/** 某个技能目录下的全部文件（含子目录），SKILL.md 排最前 */
export async function fetchSkillFiles(name: string): Promise<SkillFile[]> {
  const res = await apiFetch(withBase(`/api/skillhub/skill?name=${encodeURIComponent(name)}`));
  const data = await res.json().catch(() => ({}));
  return (data.files ?? []) as SkillFile[];
}

// ─────────── 剧本库接口 ───────────

/** 给剧本里的媒体地址补 Vite base 前缀（子路径代理下也能取到） */
function withScriptUrls(s: ScriptMeta): ScriptMeta {
  return {
    ...s,
    coverUrl: s.coverUrl ? withBase(s.coverUrl) : undefined,
    samples: (s.samples ?? []).map((x) => ({ ...x, url: withBase(x.url) })),
  };
}

/** 全部剧本 + 类目树（含 0 条的类目，当缺口看板）+ 本租户最近使用 */
export async function fetchScripts(backend?: string): Promise<{
  scripts: ScriptMeta[];
  tree: CategoryNode[];
  recent: string[];
}> {
  const q = backend ? `?backend=${encodeURIComponent(backend)}` : "";
  const res = await apiFetch(withBase(`/api/scripts${q}`));
  const data = res.ok ? await res.json().catch(() => ({})) : {};
  return {
    scripts: ((data.scripts ?? []) as ScriptMeta[]).map(withScriptUrls),
    tree: data.tree ?? [],
    recent: data.recent ?? [],
  };
}

/** 单条剧本详情：元数据 + SKILL.md 正文 */
export async function fetchScript(name: string): Promise<{ script: ScriptMeta; body: string } | null> {
  const res = await apiFetch(withBase(`/api/scripts/${encodeURIComponent(name)}`));
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  if (!data?.script) return null;
  return { script: withScriptUrls(data.script as ScriptMeta), body: data.body ?? "" };
}

/** 一条样片的分镜头脚本拆解表；没有则返回 null */
export async function fetchStoryboard(name: string, sample: string): Promise<Storyboard | null> {
  const res = await fetch(
    withBase(`/api/scripts/${encodeURIComponent(name)}/storyboard?sample=${encodeURIComponent(sample)}`),
  );
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  if (!data?.storyboard) return null;
  const sb = data.storyboard as Storyboard;
  return { ...sb, shots: sb.shots.map((s) => ({ ...s, still: s.still ? withBase(s.still) : undefined })) };
}

/** 「为当前商品推荐」：服务端确定性预筛，不调模型，可即时展示 */
export async function matchScripts(input: {
  text?: string;
  categoryLevel1?: string;
  backend?: string;
}): Promise<ScriptMatchItem[]> {
  const res = await apiFetch(withBase("/api/scripts/match"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return ((data.candidates ?? []) as ScriptMatchItem[]).map((c) => ({
    ...c,
    script: withScriptUrls(c.script),
  }));
}

/** 工具库（当前租户自助）：目录 + 已装态 */
export async function fetchTools(): Promise<ToolInfo[]> {
  const res = await apiFetch(withBase("/api/toolhub"));
  const data = res.ok ? await res.json().catch(() => ({})) : {};
  return data.tools ?? [];
}

/** 给当前租户自己装/卸一个工具，返回最新工具列表 */
export async function setToolInstalled(name: string, install: boolean): Promise<ToolInfo[]> {
  const res = await apiFetch(withBase(`/api/toolhub/${install ? "install" : "uninstall"}`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `${install ? uiText("安装") : uiText("卸载")}${uiText("失败")}`);
  return data.tools ?? [];
}

/** 当前租户的全部智能体（内置默认体在前） */
export async function fetchAgents(): Promise<AgentDef[]> {
  const res = await apiFetch(withBase("/api/agents"));
  const data = res.ok ? await res.json().catch(() => ({})) : {};
  return data.agents ?? [];
}

/** 更新已有智能体的配置 */
export async function saveAgent(input: {
  id: string;
  label: string;
  systemPrompt?: string;
  skills?: string[] | null;
  tools?: string[] | null;
  videoBackend?: string;
  model?: string;
  thinkingLevel?: string;
  /** null = 显式清空（回到「不设」）；undefined = 不带这个字段 */
  temperature?: number | null;
}): Promise<{ agents: AgentDef[]; modelWarning?: string }> {
  const res = await apiFetch(withBase("/api/agents"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? uiText("保存失败"));
  return { agents: data.agents ?? [], modelWarning: data.modelWarning };
}

/** 给当前租户自己装/卸一个技能，返回最新已装列表；失败抛错（文案直接展示） */
export async function setSkillInstalled(name: string, install: boolean): Promise<InstalledSkill[]> {
  const res = await apiFetch(withBase(`/api/skillhub/${install ? "install" : "uninstall"}`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `${install ? uiText("安装") : uiText("卸载")}${uiText("失败")}`);
  return data.installed ?? [];
}

export interface PiFile {
  path: string;
  ext: string;
  isText: boolean;
  truncated: boolean;
  content: string;
}

/** 拉取 .pi 文件夹（只读预览） */
export async function fetchPiFiles(): Promise<PiFile[]> {
  const res = await apiFetch(withBase("/api/pi-files"));
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({ files: [] }));
  return (data.files ?? []) as PiFile[];
}

/**
 * 发起一次对话，逐个事件回调。返回可中止句柄。
 * 用 fetch + ReadableStream 解析 SSE（EventSource 不支持 POST）。
 */
/** 产出了实质内容的事件类型（收到过这些就不自动重试，避免重复触发生成等副作用） */
const CONTENT_TYPES = new Set([
  "token",
  "thinking",
  "tool_start",
  "script",
  "progress",
  "video",
  "image",
  "audio",
  "tool_end",
]);
const MAX_RETRIES = 2;

export function streamChat(
  params: {
    message: string;
    sessionId: string;
    agentId: string;
    history?: Array<{ role: string; text: string }>;
    imageDataUrl?: string;
    /** 用户在输入框指定的剧本；不传则由 pick_script 智能匹配 */
    scriptId?: string;
  },
  onEvent: (ev: ServerEvent) => void,
  onDone: (err?: Error) => void,
): ChatHandle {
  const controller = new AbortController();

  /** 跑一次请求；返回 true=正常结束，抛错=连接异常。gotContent 记录本次是否已产出实质内容。 */
  const runOnce = async (state: { gotContent: boolean }): Promise<void> => {
    const res = await apiFetch(withBase("/api/chat"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      throw new Error(`${uiText("请求失败 (")}${res.status}) ${text}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) !== -1) {
        const chunk = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLines = chunk
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart());
        if (dataLines.length === 0) continue;
        try {
          const ev = normalizeEventUrls(JSON.parse(dataLines.join("\n")) as ServerEvent);
          if ((ev as { type: string }).type === "ping") continue; // 心跳，忽略
          if (CONTENT_TYPES.has((ev as { type: string }).type)) state.gotContent = true;
          onEvent(ev);
        } catch {
          /* 忽略非 JSON */
        }
      }
    }
  };

  (async () => {
    for (let attempt = 0; ; attempt++) {
      const state = { gotContent: false };
      try {
        await runOnce(state);
        onDone(); // 正常结束
        return;
      } catch (err) {
        if (controller.signal.aborted) return onDone(); // 用户主动中止
        // 仅在"本次尝试还没产出任何实质内容"且仍有重试次数时自动重连当前轮；
        // 一旦已出 token/工具/视频等，不自动重试（避免重复生成），交给上层报错
        if (!state.gotContent && attempt < MAX_RETRIES) {
          await new Promise((r) => setTimeout(r, (attempt + 1) * 1000));
          continue;
        }
        return onDone(err instanceof Error ? err : new Error(String(err)));
      }
    }
  })();

  return { abort: () => controller.abort() };
}
