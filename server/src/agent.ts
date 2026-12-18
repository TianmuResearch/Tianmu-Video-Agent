import { inEnglish } from "./language.js";
/**
 * pi agent 装配。
 * - 复用一份 AuthStorage / ModelRegistry / 解析后的 Model（进程级）
 * - 每个 web 会话按 agent 类型创建独立 AgentSession：用受限 resourceLoader 只加载该 agent 的 skill
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  AuthStorage,
  DefaultResourceLoader,
  ModelRegistry,
  SessionManager,
  createAgentSession,
  getAgentDir,
  loadSkillsFromDir,
  resolveCliModel,
  type AgentSession,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { buildAgentConfig, type SessionContext } from "./agents.js";
import { DEFAULT_THINKING, getAgent, resolveAgent } from "./agenthub.js";
import { MODEL_OPTIONS } from "./models.js";
import { REPO_ROOT, SKILLHUB_DIR, SYSTEM_REFERENCES_DIR, tenantPaths } from "./paths.js";
import { ensureDefaultInstall } from "./skillhub.js";
import { BUILTIN_TOOLS, ensureDefaultTools } from "./toolhub.js";
import { createSafeReadTool } from "./tools/safeRead.js";
import { createSafeFindTool, createSafeLsTool } from "./tools/safeListTools.js";
import { ensureEnvProxyDispatcher } from "./proxyAgent.js";

// 路径常量的真源在 paths.ts（叶子模块，断循环依赖）；这里转出，保持既有引用不变
export { REPO_ROOT, SKILLHUB_DIR, SYSTEM_REFERENCES_DIR, tenantPaths };

export interface AgentServices {
  authStorage: AuthStorage;
  modelRegistry: ModelRegistry;
  model: import("@earendil-works/pi-ai").Model<any>;
  mediaDir: string;
}

let servicesPromise: Promise<AgentServices> | undefined;

function injectEnvKeys(auth: AuthStorage) {
  const map: Record<string, string | undefined> = {
    anthropic: process.env.ANTHROPIC_API_KEY,
    openrouter: process.env.OPENROUTER_API_KEY,
    openai: process.env.OPENAI_API_KEY,
    google: process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY,
  };
  for (const [provider, key] of Object.entries(map)) {
    if (key) auth.setRuntimeApiKey(provider, key);
  }
}

function parseModelSpec(spec: string): { provider: string; model: string } {
  const i = spec.indexOf("/");
  if (i === -1) return { provider: "anthropic", model: spec };
  return { provider: spec.slice(0, i), model: spec.slice(i + 1) };
}

/**
 * 把规格串解析成 Model。**按规格串缓存**：每个智能体可以各用各的模型，
 * 而 resolveCliModel 每次都要翻一遍注册表，建一次会话解析一次纯属浪费。
 * 解析失败抛错并带上可用示例——这条错误会一路冒到保存智能体的接口，
 * 让用户在填错模型名时当场看到，而不是等到聊天报"网络错误"。
 */
const modelCache = new Map<string, import("@earendil-works/pi-ai").Model<any>>();

const modelWarnings = new Map<string, string | undefined>();

/** 输出上限的兜底值：本项目最长的回复（多分镜脚本）也远不到这个数 */
const SANE_MAX_TOKENS = 16384;

/** 限制输出预留量，为分镜、参考素材和工具结果留出上下文窗口。 */
function clampMaxTokens(spec: string, model: import("@earendil-works/pi-ai").Model<any>): void {
  const ctx = model.contextWindow ?? 0;
  const max = model.maxTokens ?? 0;
  if (!ctx || !max) return;
  const safe = Math.min(SANE_MAX_TOKENS, Math.floor(ctx / 4));
  if (max <= safe) return;
  model.maxTokens = safe;
  const pct = Math.round((max / ctx) * 100);
  console.warn(
    `[agent] ${spec} 登记的 maxTokens(${max}) 占上下文(${ctx}) 的 ${pct}%，` +
      `输入可用额度被挤到 ${ctx - max}，已下调为 ${safe}`,
  );
}

/** 返回模型及注册表警告。自定义模型 ID 仍可传给兼容服务。 */
export function resolveModelSpecDetailed(
  svc: AgentServices,
  spec: string,
): { model: import("@earendil-works/pi-ai").Model<any>; warning?: string } {
  const key = spec.trim();
  const cacheKey = (inEnglish() ? "en:" : "zh:") + key;
  const hit = modelCache.get(cacheKey);
  if (hit) return { model: hit, warning: modelWarnings.get(cacheKey) };
  const { provider, model: modelId } = parseModelSpec(key);
  const resolved = resolveCliModel({ cliProvider: provider, cliModel: modelId, modelRegistry: svc.modelRegistry });
  if (!resolved.model) {
    const available = svc.modelRegistry
      .getAvailable()
      .map((m) => `${m.provider}/${m.id}`)
      .slice(0, 8)
      .join(", ");
    throw new Error(
      inEnglish() ? `Could not resolve model ${key}: ${resolved.error ?? "check model ID and credentials"}. Available models: ${available || "(none)"}` :
      `无法解析模型 "${key}"（${resolved.error ?? "未找到或无鉴权"}）。可用示例：${available || "(无)"}`,
    );
  }
  // 候选模型可使用服务端自定义 ID。
  if (resolved.warning && MODEL_OPTIONS.some((m) => m.id === key)) {
    resolved.warning = inEnglish()
      ? `Using fallback metadata for ${key}. Its configured context window is ${resolved.model.contextWindow} tokens.`
      : `pi 的模型注册表还没收录 ${key}，按兜底元信息运行` +
      `（上下文按 ${resolved.model.contextWindow} 算，可能小于该模型标称值，长轨迹会更早触发压缩）。` +
      "拼写无需怀疑——它在候选表里，是验证过可调通的。";
  }
  if (resolved.warning) console.warn(`[agent] 模型解析警告(${key}):`, resolved.warning);
  clampMaxTokens(key, resolved.model);
  modelCache.set(cacheKey, resolved.model);
  modelWarnings.set(cacheKey, resolved.warning);
  return { model: resolved.model, warning: resolved.warning };
}

export function resolveModelSpec(
  svc: AgentServices,
  spec: string,
): import("@earendil-works/pi-ai").Model<any> {
  return resolveModelSpecDetailed(svc, spec).model;
}

export async function getServices(): Promise<AgentServices> {
  if (!servicesPromise) {
    servicesPromise = (async () => {
      // pi 被 import 后会清掉 NODE_USE_ENV_PROXY 装的代理 dispatcher，这里把它装回（详见 proxyAgent.ts）
      ensureEnvProxyDispatcher();

      const authStorage = AuthStorage.create();
      injectEnvKeys(authStorage);

      const modelRegistry = ModelRegistry.create(authStorage);
      modelRegistry.refresh();

      // Moonshot（Kimi）开放平台：OpenAI 兼容，注册为自定义 provider，支持 moonshot/kimi-k3
      // kimi-k3 支持图片输入（走关键帧）；视频输入需先上传 Moonshot 存储，暂未接。
      if (process.env.MOONSHOT_API_KEY) {
        authStorage.setRuntimeApiKey("moonshot", process.env.MOONSHOT_API_KEY);
        modelRegistry.registerProvider("moonshot", {
          name: "Moonshot (Kimi)",
          baseUrl: process.env.MOONSHOT_BASE_URL ?? "https://api.moonshot.cn/v1",
          apiKey: process.env.MOONSHOT_API_KEY,
          api: "openai-completions",
          models: [
            {
              id: "kimi-k3",
              name: "Kimi K3",
              /** 启用 reasoning 后，适配器才会将所选思考档位传给模型。 */
              reasoning: true,
              compat: { supportsReasoningEffort: true },
              thinkingLevelMap: { off: "none" },
              input: ["text", "image"],
              contextWindow: 262144,
              maxTokens: 16384,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        } as never);
      }

      /** 将用户配置的 OpenAI 兼容端点注册为 local provider。 */
      if (process.env.LOCAL_MODEL_BASE_URL) {
        const ids = (process.env.LOCAL_MODEL_IDS ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (!ids.length) {
          console.warn("[agent] 设了 LOCAL_MODEL_BASE_URL 但没设 LOCAL_MODEL_IDS，跳过 local provider 注册");
        } else {
          // sglang/vLLM 默认不校验 key，但 pi 没有 key 就认为该 provider 未鉴权、直接不给解析，
          // 所以没配就塞个占位串（服务端会忽略）。
          const key = process.env.LOCAL_MODEL_API_KEY ?? "EMPTY";
          authStorage.setRuntimeApiKey("local", key);
          const ctx = Math.max(1, Number(process.env.LOCAL_MODEL_CONTEXT ?? "32768") || 32768);
          modelRegistry.registerProvider("local", {
            name: "自建模型",
            baseUrl: process.env.LOCAL_MODEL_BASE_URL,
            apiKey: key,
            api: "openai-completions",
            models: ids.map((id) => ({
              id,
              name: id,
              /** 将 SDK 的思考档位映射为兼容服务接受的取值。 */
              reasoning: true,
              compat: { supportsReasoningEffort: true },
              thinkingLevelMap: { off: "none", minimal: "low", xhigh: "high" },
              input: ["text"],
              contextWindow: ctx,
              /** 限制输出预算，使输入和输出的总长度不超出模型窗口。 */
              maxTokens: Math.max(
                512,
                Math.min(Number(process.env.LOCAL_MODEL_MAX_TOKENS ?? "4096") || 4096, Math.floor(ctx / 4)),
              ),
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            })),
          } as never);
        }
      }

      const spec = process.env.AGENT_MODEL ?? "moonshot/kimi-k3";
      const { provider, model: modelId } = parseModelSpec(spec);
      const resolved = resolveCliModel({
        cliProvider: provider,
        cliModel: modelId,
        modelRegistry,
      });
      if (!resolved.model) {
        const available = modelRegistry
          .getAvailable()
          .map((m) => `${m.provider}/${m.id}`)
          .slice(0, 10)
          .join(", ");
        throw new Error(
          `无法解析 AGENT_MODEL="${spec}"（${resolved.error ?? "未找到或无鉴权"}）。可用示例：${available || "(无)"}`,
        );
      }
      if (resolved.warning) console.warn("[agent] 模型解析警告:", resolved.warning);

      const mediaDir = resolve(REPO_ROOT, process.env.MEDIA_DIR ?? "media");
      return { authStorage, modelRegistry, model: resolved.model, mediaDir };
    })();
  }
  return servicesPromise;
}

export interface AgentSessionEntry {
  session: AgentSession;
  ctx: SessionContext;
}

/**
 * 把「该租户 + 该智能体」当前生效的工具集应用到 session。
 *
 * 必须在两个时机调用：① 建完 session；② **每次 session.reload() 之后**——
 * reload 会走 pi 的 _refreshToolRegistry，它在 allowedToolNames 存在时会把
 * 全部 allowed 工具重新塞回激活列表（agent-session.js:1967），
 * 不补这一下，装个技能就会把用户卸掉的工具全开回来。
 */
export function applyAgentTools(entry: AgentSessionEntry): void {
  const { tools } = resolveAgent(entry.ctx.tenantId, getAgent(entry.ctx.tenantId, entry.ctx.agentId));
  try {
    entry.session.setActiveToolsByName([...BUILTIN_TOOLS, ...tools]);
  } catch (e) {
    if (process.env.DEBUG_EVENTS) console.warn("[toolhub] setActiveToolsByName 失败:", e);
  }
}

/** 按「智能体定义」创建 session（技能/工具都取自租户安装态 ∩ 该智能体的选择） */
export async function createAgentSessionFor(ctx: SessionContext): Promise<AgentSessionEntry> {
  const svc = await getServices();
  const tp = tenantPaths(ctx.tenantId); // A2：按租户隔离技能/会话/media
  mkdirSync(tp.skills, { recursive: true });
  mkdirSync(tp.sessions, { recursive: true });
  mkdirSync(tp.media, { recursive: true });
  // 首次见到该租户：把中心技能库/工具目录的默认集装上（之后卸载是粘性的，不会被装回）
  ensureDefaultInstall(ctx.tenantId);
  ensureDefaultTools(ctx.tenantId);
  // 生成/下载类工具写到「租户」media 目录；告知 agent 的本地读取前缀（相对项目根）
  const mediaReadPrefix = relative(REPO_ROOT, tp.media);
  const { allTools, activeToolNames, skillNames, systemPrompt, def } = buildAgentConfig(ctx, {
    mediaDir: tp.media,
    mediaReadPrefix,
    skillsDir: tp.skills,
  });
  // 每个智能体可以指定自己的 agentic 模型；没指定就用全局 AGENT_MODEL 解析出来的那个
  const model = def.model ? resolveModelSpec(svc, def.model) : svc.model;

  const now = new Date();
  const y = now.getFullYear();
  const mo = now.getMonth() + 1;
  const dateStr = `${y}-${String(mo).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const season = mo === 12 || mo <= 2 ? "冬季" : mo <= 5 ? "春季" : mo <= 8 ? "夏季" : "秋季";

  const resourceLoader = new DefaultResourceLoader({
    cwd: REPO_ROOT,
    agentDir: getAgentDir(),
    // 技能集 = 租户装了什么（租户目录里的软链 + 自建 custom-*）∩ 该智能体选了什么。
    // 每次 override 都重扫目录、重算定义，不缓存——这样 session.reload() 能立刻反映
    // 新装/新建的技能，以及智能体定义的改动
    // （旧实现把列表在建 session 时算死并被闭包捕获，reload 后仍是旧列表，create_skill 的热重载其实不生效）。
    // pi 自动发现的 `all`（.pi/skills、~/.pi/skills）一律丢弃：技能库在 .pi/skillhub，不装就不该可见。
    skillsOverride: ({ diagnostics }) => {
      const onDisk = loadSkillsFromDir({ dir: tp.skills, source: "project" }).skills;
      const picked = resolveAgent(ctx.tenantId, getAgent(ctx.tenantId, ctx.agentId)).skills;
      return { skills: onDisk.filter((s) => picked.includes(s.name)), diagnostics };
    },
    systemPrompt,
    appendSystemPrompt: [
      inEnglish() ? `Today is ${dateStr}. For current trends, seasonal topics, or recent events, search for up-to-date sources using the current year and month.` :
      `当前真实日期：${dateStr}（${y}年${mo}月，${season}）。这是你回答一切"最新/最近/今年/近期/热门/当季/节日"话题的时间基准。` +
        `涉及时效性内容（热点/趋势/节点）必须用实时检索（关键词带当前年份 ${y} 月份${mo}），不要只凭记忆罗列，否则极易给出过时内容。`,
    ],
  });
  // 传入自定义 loader 时必须自己 reload，否则 systemPrompt/skills/appendSystemPrompt 都不会生效
  // （createAgentSession 只会 reload 它自己新建的 loader）
  await resourceLoader.reload();

  // 受限 read/ls/find：只准读·列·搜 技能库(.pi/skillhub) + 参考 + 本租户技能 + 本租户 media + 共享 media(sfx/bgm)；
  // 拒 .env/越界/密钥/别租户（A3+A2b）。三者共用同一白名单。
  const allowedRoots = [
    SKILLHUB_DIR,
    SYSTEM_REFERENCES_DIR,
    tp.skills,
    tp.media,
    resolve(REPO_ROOT, svc.mediaDir),
  ];
  const safeRead = createSafeReadTool(REPO_ROOT, allowedRoots);
  const safeLs = createSafeLsTool(REPO_ROOT, allowedRoots);
  const safeFind = createSafeFindTool(REPO_ROOT, allowedRoots);

  const { session } = await createAgentSession({
    cwd: REPO_ROOT,
    authStorage: svc.authStorage,
    modelRegistry: svc.modelRegistry,
    model,
    // 按智能体配置选择思考档位。
    thinkingLevel: (def.thinkingLevel ?? DEFAULT_THINKING) as never,
    resourceLoader,
    // ⚠️ 这里必须传**工具全集**：pi 把它当 allowedToolNames，会用来过滤工具注册表本身
    // （sdk.js:132 + agent-session.js:1914），没列进来的工具运行时再也启不起来。
    // 真正激活哪些，建完 session 后由 applyAgentTools 收窄。
    tools: [safeRead.name, safeLs.name, safeFind.name, ...allTools.map((t) => t.name)],
    // safeRead/safeLs/safeFind 是强类型 Tool*Definition，与自定义工具数组泛型不同，用 never 桥接（运行时形状一致）
    customTools: [safeRead as never, safeLs as never, safeFind as never, ...allTools],
    // 持久化会话轨迹到 租户/sessions/<convId>.jsonl（含系统提示/消息/工具入参与返回），
    // 供分析与蒸馏；id=前端 convId 便于对应；A2：按租户隔离
    sessionManager: SessionManager.create(REPO_ROOT, tp.sessions, {
      id: ctx.sessionId,
    }),
  });

  /**
   * 采样温度：**只在该体显式配了才发**，没配就整个字段不带、用服务端默认。
   *
   * pi 的 createAgentSession 没有 temperature 这个口子（选项里只有 thinkingLevel），
   * 但 Agent 暴露了 onPayload —— 发请求前可以检视/替换 payload 的官方钩子。
   * 用它而不是补 fetch：onPayload 挂在**这一个 session** 上，天然按体隔离；
   * 补全局 fetch 的话拿不到「这个请求属于哪个智能体」，做不到按体不同温度。
   *
   * 返回新对象而不是原地改：钩子的约定是「返回 undefined 表示不变」，
   * 原地改再返回 undefined 能work但依赖实现细节，没必要赌。
   */
  const temp = def.temperature;
  if (temp !== undefined) {
    session.agent.onPayload = (payload: unknown) =>
      payload && typeof payload === "object" ? { ...(payload as object), temperature: temp } : undefined;
  }

  const entry: AgentSessionEntry = { session, ctx };
  // 建完先收窄：上面 tools 传的是全集，pi 默认会把 allowed 的全部激活
  applyAgentTools(entry);
  if (process.env.DEBUG_EVENTS) {
    console.log(`[agent] ${ctx.agentId ?? "默认"} 激活工具:`, session.getActiveToolNames?.().join(", "));
  }

  // 长对话防炸：显式开启自动上下文压缩（接近上下文窗口时自动摘要收缩，
  // 缓解"轮数多→上下文膨胀→请求变慢/超时→network error"）
  try {
    session.setAutoCompactionEnabled(true);
  } catch {
    /* 老版本 SDK 无此方法则忽略 */
  }

  // 蒸馏用：把组装好的完整系统提示（基座 + 日期 + <available_skills>）落盘为 sidecar，
  // 会话 JSONL 不含系统提示，导出器据此前置，补全"模型实际输入"
  try {
    const sp = session.systemPrompt;
    if (sp) {
      writeFileSync(join(tp.sessions, `${ctx.sessionId}.system.txt`), sp, "utf8");
    }
  } catch {
    /* 拿不到系统提示则跳过 */
  }

  // 同理落一份**工具定义**旁车。工具不进系统提示文本——它们走的是 API 原生 tool-calling 参数
  // （ToolDefinition 的 name/description/parameters 序列化成 JSON Schema），所以会话 JSONL 里
  // 只有 toolCall 的名字与 arguments、没有 schema。不补这份，蒸馏语料就是"模型凭空喊出工具名"，
  // 学不到"看着工具定义选工具"。激活集按租户/智能体不同而不同，必须**跟着会话**存而不是事后猜。
  try {
    const active = new Set(session.getActiveToolNames?.() ?? activeToolNames);
    const defs = [...allTools, safeRead as never, safeLs as never, safeFind as never]
      .filter((t: ToolDefinition) => active.has(t.name))
      .map((t: ToolDefinition) => ({
        name: t.name,
        description: t.description ?? "",
        parameters: t.parameters,
      }));
    writeFileSync(
      join(tp.sessions, `${ctx.sessionId}.tools.json`),
      JSON.stringify(defs, null, 2),
      "utf8",
    );
  } catch (e) {
    if (process.env.DEBUG_EVENTS) console.warn("[agent] 工具旁车写入失败:", e);
  }

  return entry;
}
