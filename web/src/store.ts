/** 会话浏览器持久化（localStorage）。服务端不落盘，这里是唯一持久层。 */
import type { AgentId, ChatMessage, ConvIndexEntry, Conversation } from "./types";

const INDEX_KEY = "tianmu.index";
const convKey = (id: string) => `tianmu.conv.${id}`;
// 「正在流式/被中断」的会话 id 集合：send 开始置位，正常收尾清位。
// 页面刷新/标签卡死会丢内存态，但这个标记留在 localStorage，
// 下次打开该会话据此触发「从服务端轨迹对账恢复」（见 App.recoverFromServer）。
const STREAMING_KEY = "tianmu.streaming";
/**
 * 上次正在看的会话 id。刷新后应当回到**你刚才看的那条**，而不是索引里最新建的那条——
 * 手机预览/切回电脑版是靠整页 reload 生效的，不记这个就会一切换就跳走。
 */
const LAST_CONV_KEY = "tianmu.lastconv";

export function setLastConv(id: string): void {
  try {
    localStorage.setItem(LAST_CONV_KEY, id);
  } catch {
    /* ignore */
  }
}

/** 上次看的会话；已被删掉则返回 undefined，交由调用方回落 */
export function getLastConv(): string | undefined {
  const id = localStorage.getItem(LAST_CONV_KEY) ?? undefined;
  return id && loadIndex().some((e) => e.id === id) ? id : undefined;
}

function readJSON<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

/** 标记某会话「流式进行中」；on=false 清除。用于断流/刷新后判断哪一轮需要回服务端补全。 */
export function markStreaming(id: string, on: boolean): void {
  let ids = readJSON<string[]>(STREAMING_KEY, []);
  const has = ids.includes(id);
  if (on === has) return;
  ids = on ? [...ids, id] : ids.filter((x) => x !== id);
  try {
    localStorage.setItem(STREAMING_KEY, JSON.stringify(ids));
  } catch {
    /* ignore */
  }
}

/** 该会话上次是否在流式中被中断（未正常收尾）→ 打开时应对账恢复 */
export function wasStreaming(id: string): boolean {
  return readJSON<string[]>(STREAMING_KEY, []).includes(id);
}

function currentAgentId(id?: string): AgentId {
  return !id || id === "agent-creator" || id === "aigc-tianmu-video" ? "aigc-agent" : id;
}

export function loadIndex(): ConvIndexEntry[] {
  // 老数据的字段叫 agentType（且可能是已下线的 "shopping-agent"）→ 读时归一成 agentId
  return readJSON<Array<ConvIndexEntry & { agentType?: string }>>(INDEX_KEY, []).map((e) => ({
    ...e,
    agentId: currentAgentId(e.agentId ?? e.agentType),
  }));
}

/** 排序键：创建时间（老数据回落 updatedAt）。用它而不是 updatedAt——后者在流式生成时每个 token 都在变，会让侧栏不停重排。 */
const orderKey = (e: ConvIndexEntry): number => e.createdAt ?? e.updatedAt;

/** 某智能体的会话列表：新建的在上，位置固定，不因活跃/点击而跳动 */
export function listByAgent(agentId: AgentId): ConvIndexEntry[] {
  return loadIndex()
    .filter((e) => e.agentId === agentId)
    .sort((a, b) => orderKey(b) - orderKey(a));
}

/** 全部会话（含定义已不存在的智能体的），新建在上 */
export function listConvs(): ConvIndexEntry[] {
  return loadIndex().sort((a, b) => orderKey(b) - orderKey(a));
}

/**
 * 持久化前的裁剪：一律去掉上传图的 data URL（几 MB 的 base64，且服务端轨迹里已有）。
 *
 * `dropThinking` 只在**配额爆了退而求其次**时才置真（见 saveConv）：
 * 思考正文默认要存——不存的话刷新后思考块就空了，得点「↻ 重新同步」才回来。
 * 即使丢正文也保留这一段的壳，否则耗时徽章与时间条里最大的那块会一起消失。
 */
function trimMessage(m: ChatMessage, dropThinking: boolean): ChatMessage {
  const { image, ...rest } = m;
  if (dropThinking && rest.parts) {
    rest.parts = rest.parts.map((p) => (p.kind === "thinking" ? { ...p, text: "" } : p));
  }
  return rest;
}

export function loadConv(id: string): Conversation | null {
  return readJSON<Conversation | null>(convKey(id), null);
}

export function saveConv(conv: Conversation): void {
  const pack = (dropThinking: boolean) =>
    JSON.stringify({ ...conv, messages: conv.messages.map((m) => trimMessage(m, dropThinking)) });
  try {
    localStorage.setItem(convKey(conv.id), pack(false));
  } catch {
    // 配额爆了 → 退一步只丢思考正文（体积大头），保住会话本身。
    // 整条写不进去比丢思考严重得多；丢掉的思考仍可用「↻ 重新同步」从服务端轨迹补回。
    try {
      localStorage.setItem(convKey(conv.id), pack(true));
    } catch {
      /* 仍然超额：放弃本次写入（与改动前行为一致） */
    }
  }
  // 更新索引。createdAt 是排序键，一旦定下就不再变：
  // 沿用旧值 → 老数据（没有 createdAt）回落到它**原本的** updatedAt（保住既有位置，
  // 否则老会话一收到新消息就会被定成"此刻"、跳到顶上）→ 都没有才用当前时间。
  const index = loadIndex();
  const prev = index.find((e) => e.id === conv.id);
  const rest = index.filter((e) => e.id !== conv.id);
  rest.push({
    id: conv.id,
    agentId: conv.agentId,
    title: conv.title,
    updatedAt: conv.updatedAt,
    createdAt: conv.createdAt ?? prev?.createdAt ?? prev?.updatedAt ?? conv.updatedAt,
  });
  try {
    localStorage.setItem(INDEX_KEY, JSON.stringify(rest));
  } catch {
    /* ignore */
  }
}

export function newConv(agentId: AgentId): Conversation {
  const now = Date.now();
  const conv: Conversation = {
    id: crypto.randomUUID(),
    agentId,
    title: "新会话",
    updatedAt: now,
    createdAt: now,
    messages: [],
  };
  saveConv(conv);
  return conv;
}

export function deleteConv(id: string): void {
  try {
    localStorage.removeItem(convKey(id));
  } catch {
    /* ignore */
  }
  const index = loadIndex().filter((e) => e.id !== id);
  localStorage.setItem(INDEX_KEY, JSON.stringify(index));
  // 删掉的正好是「上次在看的」→ 清掉标记，免得下次开机指向一条不存在的会话
  if (localStorage.getItem(LAST_CONV_KEY) === id) localStorage.removeItem(LAST_CONV_KEY);
}

/** 开头的客套/填充词，去掉后标题才落在真正的信息上（「帮我把这件T恤…」→「这件T恤…」） */
const FILLER = /^(帮我|帮忙|请你|请|麻烦|我想要|我想|我要|我需要|能不能|可不可以|可以|你好|hi|hello|那个)[，,、。\s]*/i;
/** 句读：先按句子切，再按分句切 */
const SENTENCE = /[。！？!?\n]+/;
const CLAUSE = /[，,、；;：:]+/;
/** 标题宽度上限（半角为 1，中日韩全角为 2）：中文约 22 字，英文约 44 字符，视觉长度接近 */
const MAX_WIDTH = 44;
const charWidth = (ch: string): number => (/[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹯＀-｠￠-￦]/.test(ch) ? 2 : 1);

/** 按显示宽度裁剪，超了加省略号 */
function clampWidth(s: string, max: number): string {
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    w += charWidth(s[i]);
    if (w > max) return s.slice(0, i).trimEnd() + "…";
  }
  return s;
}

/**
 * 从第一条用户消息派生一个可读标题。
 * 不再硬截前 20 字（常把一句话拦腰砍断），而是：去客套 → 取首句 → 首句太短就再接一个分句 → 收尾裁剪。
 */
export function deriveTitle(messages: ChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === "user" && m.text.trim());
  if (!firstUser) {
    // 只发了图/视频还没打字的会话
    const withMedia = messages.find((m) => m.role === "user" && (m.image || m.video));
    return withMedia ? "商品图会话" : "新会话";
  }

  let t = firstUser.text.replace(/\s+/g, " ").trim();
  let prev = "";
  while (t !== prev) {
    prev = t;
    t = t.replace(FILLER, "");
  }
  if (!t) t = firstUser.text.trim();

  const first = t.split(SENTENCE)[0]?.trim() || t;
  const clauses = first.split(CLAUSE).map((s) => s.trim()).filter(Boolean);
  let title = clauses[0] ?? first;
  // 首个分句太短（如「这件T恤」）信息不足，再接一个
  if (title.length < 8 && clauses[1]) title = `${title}·${clauses[1]}`;

  title = title.replace(/[。，,、；;：:！!？?\s]+$/, "");
  return title ? clampWidth(title, MAX_WIDTH) : "新会话";
}

/** 构造发给后端的历史（纯文本，用于冷会话重放）；助手文本从 parts 里取 */
export function toHistory(messages: ChatMessage[]): Array<{ role: string; text: string }> {
  return messages
    .map((m) => {
      let text = m.text;
      if (m.role === "assistant" && m.parts) {
        text = m.parts
          .filter((p) => p.kind === "text")
          .map((p) => (p.kind === "text" ? p.text : ""))
          .join("\n")
          .trim();
      }
      return { role: m.role, text: (text ?? "").trim() };
    })
    .filter((x) => x.text);
}
