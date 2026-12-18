import { LanguageSelect } from "./components/LanguageSelect";
import { t as uiText, useLanguage } from "./locale";
import { useEffect, useRef, useState } from "react";
import {
  streamChat,
  analyzeVideo,
  attachSession,
  createShare,
  fetchAgents,
  fetchScript,
  fetchMe,
  proxyImage,
  type AgentDef,
  type Me,
  type ProductItem,
  type ScriptMeta,
} from "./api";
import { Admin } from "./Admin";
import { putProducts } from "./productStore";
import { reduceEvent, sumUsage } from "./eventReducer";
import { fileToDownscaledDataUrl, urlToDownscaledDataUrl } from "./image";
import { Message } from "./components/Message";
import { Sidebar } from "./components/Sidebar";
import { WorkspacePanel } from "./components/WorkspacePanel";
import { HubPanel } from "./components/HubPanel";
import { AgentEditor } from "./components/AgentEditor";
import { ProductPicker } from "./components/ProductPicker";
import { ScriptLibrary } from "./components/ScriptLibrary";
import { ScriptPicker } from "./components/ScriptPicker";
import { SlashSkills, slashQuery } from "./components/SlashSkills";
import {
  deriveTitle,
  getLastConv,
  setLastConv,
  listByAgent,
  listConvs,
  loadConv,
  newConv,
  deleteConv,
  saveConv,
  toHistory,
  markStreaming,
  wasStreaming,
} from "./store";
import { isFramed, setMode } from "./viewMode";
import type { AgentId, ChatMessage, MsgPart, TokenUsage } from "./types";

let uid = 0;
const nextId = () => `m${++uid}-${Date.now()}`;

interface EmptyHint {
  title: string;
  /** 兼作顶栏智能体名下的副标题 */
  desc: string;
  examples: string[];
}

/** 出片体的默认开屏 */
const DEFAULT_EMPTY: EmptyHint = {
  title: "把商品做成带货短视频",
  desc: "上传商品图 + 描述卖点，AI 设计分镜口播并生成竖屏视频",
  examples: [
    "你有什么工具和技能？", // 自我介绍：各智能体通用
    "最近有什么带货热点？结合热点帮我选品做条短视频", // 热点带货
    "拆解一条同类爆款视频，用它的结构给我的商品做条带货视频", // 爆款复刻
  ],
};

export function App() {
  const locale = useLanguage();
  const [me, setMe] = useState<Me | null>(null);
  const [agentId, setAgentId] = useState<AgentId>("aigc-agent");
  const [agents, setAgents] = useState<AgentDef[]>([]);
  const [convId, setConvId] = useState<string | undefined>(undefined);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [navVersion, setNavVersion] = useState(0);

  const [input, setInput] = useState("");
  // 按会话记录"生成中"，不同会话可并发；只有当前会话在生成时才禁用发送
  const [busyConvs, setBusyConvs] = useState<Set<string>>(new Set());
  const [image, setImage] = useState<string | undefined>(undefined);
  const [video, setVideo] = useState<string | undefined>(undefined); // 已上传的参考视频 /media url（附件，等文本一起发）
  const [imgErr, setImgErr] = useState<string | undefined>(undefined);
  const [vidBusy, setVidBusy] = useState(false);
  const [assetVersion, setAssetVersion] = useState(0);
  const [skillHubOpen, setSkillHubOpen] = useState(false);
  // 窄屏抽屉开关（宽屏下 CSS 让两侧面板常驻，这两个状态不起作用）
  const [navOpen, setNavOpen] = useState(false);
  const [wsOpen, setWsOpen] = useState(false);
  // 剧本：和商品图/参考视频一样是「附件」，跟随本次发送，用完即走
  const [script, setScript] = useState<ScriptMeta | undefined>(undefined);
  const selectedScriptId = script?.name;
  useEffect(() => {
    if (!selectedScriptId) return;
    let active = true;
    fetchScript(selectedScriptId).then(result => {
      if (active && result) setScript(previous => previous?.name === selectedScriptId ? result.script : previous);
    }).catch(() => {});
    return () => { active = false; };
  }, [locale, selectedScriptId]);

  const [scriptLibOpen, setScriptLibOpen] = useState(false);
  // 选择弹层：attach=挂到输入框等发送；switch=从回执卡换剧本，选完立刻补发重做指令
  const [picker, setPicker] = useState<"attach" | "switch" | undefined>(undefined);
  const [agentEditor, setAgentEditor] = useState<AgentDef | undefined>(undefined);
  const [productPickerOpen, setProductPickerOpen] = useState(false);
  // 选中的技能模板（name）：发送时强制注入「请用【X】技能」前缀；切会话清空
  const [selectedSkill, setSelectedSkill] = useState<string | undefined>(undefined);
  // 选中的商品：{label 显示名, brief 商品信息文本}；发送时拼进 prompt 背后，不进输入框
  const [selectedProduct, setSelectedProduct] = useState<{ label: string; brief: string } | undefined>(undefined);
  const [resyncing, setResyncing] = useState(false);
  // 分享：生成中标记 + 生成结果（成功即已写入剪贴板，这里只作可见回执）
  const [sharing, setSharing] = useState(false);
  const [shareUrl, setShareUrl] = useState<string | undefined>(undefined);

  // `/关键词` 补全态：由输入框内容直接推导，不另存 state（多一份 state 就会有不同步的可能）
  const slash = slashQuery(input);

  const scrollRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLInputElement>(null);
  const atBottomRef = useRef(true);
  // 当前正在查看的会话 id（供后台流式判断是否要更新可见视图）
  const currentConvIdRef = useRef<string | undefined>(undefined);
  // 各在途会话的消息工作副本（与视图解耦，保证切会话不串写）
  const streamMsgsRef = useRef<Map<string, ChatMessage[]>>(new Map());
  // 各在途会话的中止句柄（供"停止"按钮取消当前生成）
  const handlesRef = useRef<Map<string, { abort: () => void }>>(new Map());
  // 断线重挂的句柄（recoverFromServer 的 attach 流）；同一会话不并发挂两条
  const attachRef = useRef<Map<string, { abort: () => void }>>(new Map());
  // 持久化节流：流式期每个 token 都写 localStorage 会把整段会话反复 JSON.stringify（O(n²)，
  // 长文/大 HTML 生成时直接卡死主线程、饿死 SSE reader）。改为攒批 + 定时 flush，收尾强制 flush。
  const pendingPersistRef = useRef<Map<string, { msgs: ChatMessage[]; a: AgentId }>>(new Map());
  const persistTimerRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const busy = convId ? busyConvs.has(convId) : false;

  /** 停止当前会话正在进行的生成（中断 SSE → 服务端 abort 当前 turn） */
  function stop() {
    if (!convId) return;
    handlesRef.current.get(convId)?.abort();
  }

  // 初始：回到「上次在看的那条」，没有再退回最近建的，都没有才新建。
  // 优先上次在看的很关键：手机预览/切回电脑版是整页 reload 生效的，
  // 只按 listConvs()[0]（最新**创建**的）会一切换就跳到别的会话。
  useEffect(() => {
    const all = listConvs();
    const last = getLastConv();
    const pick = (last && all.find((e) => e.id === last)) || all[0];
    if (pick) {
      openConv(pick.agentId, pick.id);
    } else {
      const c = newConv("aigc-agent");
      setNavVersion((v) => v + 1);
      setAgentId("aigc-agent");
      setConvId(c.id);
      setLastConv(c.id);
      currentConvIdRef.current = c.id;
      setMessages([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 拉当前登录租户信息（工作区标识和头像）
  useEffect(() => {
    fetchMe().then(setMe).catch(() => setMe(null));
  }, []);

  // 拉该租户的智能体列表（内置默认体 + 自建体）
  useEffect(() => {
    let active = true;
    fetchAgents().then(rows => { if (active) setAgents(rows); })
      .catch(() => { if (active) setAgents([]); });
    return () => { active = false; };
  }, [locale]);

  // 简单 hash 路由：#/admin 进管理者视图
  const [isAdminRoute, setIsAdminRoute] = useState(window.location.hash.startsWith("#/admin"));
  useEffect(() => {
    const on = () => setIsAdminRoute(window.location.hash.startsWith("#/admin"));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);

  // 只在用户已贴近底部时才自动滚动，避免打断向上翻看
  useEffect(() => {
    if (atBottomRef.current) {
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
    }
  }, [messages]);

  function onChatScroll() {
    const el = scrollRef.current;
    if (!el) return;
    atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
  }

  function openConv(a: AgentId, id: string) {
    // 若该会话正在后台生成，用最新的工作副本；否则从本地存储读
    const live = streamMsgsRef.current.get(id);
    const conv = live ? undefined : loadConv(id);
    setAgentId(a);
    setConvId(id);
    setLastConv(id); // 刷新/切设备预览后要回到这条，而不是跳到最新建的那条
    currentConvIdRef.current = id;
    setMessages(live ?? conv?.messages ?? []);
    setImage(undefined);
    setScript(undefined);
    setInput("");
    setSelectedSkill(undefined);
    setSelectedProduct(undefined);
    // 上次流式中被中断（断流/刷新/标签卡死，未正常收尾）→ 回服务端拉权威轨迹对账补全。
    // 服务端 turn 不因客户端断开而中止，仍会跑完落盘；这里让本地残缺副本自愈。
    if (!live && wasStreaming(id)) {
      recoverFromServer(id, a).catch(() => {
        /* 拉取失败：保留本地副本，标记不清，下次打开再试 */
      });
    }
  }

  /**
   * 切智能体（左栏顶部选择器）：落到它最近一条会话；一条都没有就留空态。
   * 刻意**不**自动建会话——切来切去看一眼就会攒一堆空会话。
   */
  function switchAgent(a: AgentId) {
    if (a === agentId) return;
    const recent = listByAgent(a)[0];
    if (recent) {
      openConv(a, recent.id);
      return;
    }
    setAgentId(a);
    setConvId(undefined);
    currentConvIdRef.current = undefined;
    setMessages([]);
    setImage(undefined);
    setScript(undefined);
    setInput("");
    setSelectedSkill(undefined);
    setSelectedProduct(undefined);
  }

  function onNew(a: AgentId) {
    const c = newConv(a);
    setNavVersion((v) => v + 1);
    setAgentId(a);
    setConvId(c.id);
    setLastConv(c.id);
    currentConvIdRef.current = c.id;
    setMessages([]);
    setImage(undefined);
    setSelectedSkill(undefined);
    setSelectedProduct(undefined);
  }

  /**
   * 取当前会话 id；空态（switchAgent 落到没有会话的智能体）就现开一条。
   *
   * 建会话的时机刻意推迟到「用户真要发东西」这一刻：switchAgent 不预建是对的
   * （切来切去看一眼会攒一堆空会话，见其注释），但空态下发送/点示例/传参考视频
   * 全都因 `!convId` 静默 return，输入框看着能用、点了没反应。两边都要顾，就只能懒建。
   *
   * 读 ref 而不是 convId：setConvId 异步，同一 tick 内二次调用（如先传视频再发送）
   * 读 state 会拿到旧的 undefined，凭空多开一条会话。
   */
  function ensureConv(a: AgentId): string {
    if (currentConvIdRef.current) return currentConvIdRef.current;
    const c = newConv(a);
    setNavVersion((v) => v + 1);
    setConvId(c.id);
    setLastConv(c.id);
    currentConvIdRef.current = c.id;
    return c.id;
  }

  function onDelete(id: string) {
    deleteConv(id);
    setNavVersion((v) => v + 1);
    if (id === convId) {
      const rest = listConvs();
      if (rest.length) openConv(rest[0].agentId, rest[0].id);
      else onNew("aigc-agent");
    }
  }

  function persist(msgs: ChatMessage[], id: string, a: AgentId) {
    saveConv({ id, agentId: a, title: deriveTitle(msgs), updatedAt: Date.now(), messages: msgs });
    setNavVersion((v) => v + 1);
  }

  // 攒批持久化：记住某会话最新副本，最多每 PERSIST_INTERVAL_MS 落盘一次（首次即排期）。
  const PERSIST_INTERVAL_MS = 600;
  function schedulePersist(msgs: ChatMessage[], id: string, a: AgentId) {
    pendingPersistRef.current.set(id, { msgs, a });
    if (persistTimerRef.current.has(id)) return; // 已排期，等它到点一并写最新
    const t = setTimeout(() => {
      persistTimerRef.current.delete(id);
      const p = pendingPersistRef.current.get(id);
      if (p) {
        pendingPersistRef.current.delete(id);
        persist(p.msgs, id, p.a);
      }
    }, PERSIST_INTERVAL_MS);
    persistTimerRef.current.set(id, t);
  }
  /** 立刻把某会话待写副本落盘（收尾/切走时调，保证不因删工作副本而丢最后一段） */
  function flushPersist(id: string) {
    const t = persistTimerRef.current.get(id);
    if (t) {
      clearTimeout(t);
      persistTimerRef.current.delete(id);
    }
    const p = pendingPersistRef.current.get(id);
    if (p) {
      pendingPersistRef.current.delete(id);
      persist(p.msgs, id, p.a);
    }
  }

  // 选商品确认：选中图经代理转 data URL 作商品首帧；商品信息存起来，发送时拼进 prompt 背后（不进输入框）
  async function onPickProduct(product: ProductItem, imageUrl: string) {
    setProductPickerOpen(false);
    setImgErr(undefined);
    try {
      if (imageUrl) setImage(await urlToDownscaledDataUrl(proxyImage(imageUrl)));
    } catch {
      setImgErr(uiText("商品图加载失败，可改用「+ 商品图」手动上传"));
    }
    const brief = [
      `${uiText("商品名：")}${product.title || product.itemId}`,
      product.price ? `${uiText("到手价：¥")}${product.price}` : "",
      product.originalPrice ? `${uiText("原价：¥")}${product.originalPrice}` : "",
      product.spec ? `${uiText("规格：")}${product.spec}` : "",
      product.attrs ? `${uiText("属性：")}${product.attrs}` : "",
      product.service ? `${uiText("服务/权益：")}${product.service}` : "",
      product.link ? `${uiText("商品链接：")}${product.link}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    setSelectedProduct({ label: product.title || product.itemId, brief });
  }

  async function onPickFile(file: File | undefined) {
    setImgErr(undefined);
    if (!file) return;
    if (!file.type.startsWith("image/")) return setImgErr(uiText("请选择图片文件"));
    try {
      setImage(await fileToDownscaledDataUrl(file));
    } catch (e) {
      setImgErr(e instanceof Error ? e.message : uiText("图片处理失败"));
    }
  }

  async function onPickVideo(file: File | undefined) {
    setImgErr(undefined);
    if (!file) return;
    if (!file.type.startsWith("video/")) return setImgErr(uiText("请选择视频文件"));
    setVidBusy(true);
    try {
      // 建会话放在类型校验之后：选错文件被打回时不该凭空留下一条空会话
      const r = await analyzeVideo(ensureConv(agentId), file);
      if (r.error) setImgErr(r.error);
      // 上传成功 → 作为「参考视频」附件挂着，等用户输入需求后一起发送（不再自动固定 prompt）
      else if (r.videoUrl) setVideo(r.videoUrl);
    } catch (e) {
      setImgErr(e instanceof Error ? e.message : uiText("视频解析失败"));
    } finally {
      setVidBusy(false);
    }
  }

  function send(text: string, opts?: { scriptId?: string }) {
    const content = text.trim();
    const attachedVideo = video;
    // 换剧本重做时 scriptId 由调用方直接给（setState 异步，读 state 会拿到旧值）
    const attachedScript = opts?.scriptId ?? script?.name;
    // 只在"当前会话"正在生成时才拦截；其它会话在途不影响本次发送
    if ((!content && !image && !attachedVideo) || (convId && busyConvs.has(convId))) return;
    const a = agentId;
    const cid = ensureConv(a); // 空态下这一发就是第一句，顺手开一条新会话
    const attached = image;
    const priorHistory = toHistory(messages);
    setInput("");
    const product = selectedProduct;
    setImage(undefined);
    setVideo(undefined);
    setSelectedSkill(undefined); // 发送后清掉「做同款」选中态（本轮已带进前缀）
    setSelectedProduct(undefined); // 发送后清掉选中商品
    setScript(undefined); // 发送后清掉附着的剧本
    setBusyConvs((prev) => new Set(prev).add(cid));
    markStreaming(cid, true); // 置「流式中」标记：断流/刷新后据此回服务端对账恢复

    // 发给 agent 的消息可带若干前缀指令（气泡只显示用户原文，前缀不污染可见内容）：
    // ① 选了技能模板 → 强制用它；② 有参考视频 → 先 analyze_video 解析；③ 选了商品 → 附商品信息
    let serverMessage = attachedVideo
      ? `${uiText("先用 analyze_video 解析我上传的参考视频，然后")}${content || uiText("拆解它的结构套路、分镜节奏与口播/BGM，用于爆款复刻")}`
      : content;
    if (selectedSkill) {
      /**
       * 用户已经点名了技能，**直达**：立刻 read 它的 SKILL.md，不要再扫技能目录做路由判断。
       * 原来只写「请用「X」技能，先 read…」，模型仍会先把 <available_skills> 过一遍、
       * 有时还会改判成另一个技能——用户明确选过的事再判一遍，既慢又可能违背选择。
       * 例外只有一种：被点名的技能自己在正文里把你路由到别的技能（那是它的编排）。
       */
      serverMessage =
        `${uiText("【已指定技能：")}${selectedSkill}${uiText("】直接 read 它的 SKILL.md 并严格按其流程执行本次需求。")}\n` +
        `${uiText("不要再判断该用哪个技能、不要扫技能目录——除非该技能的正文明确把你转到另一个技能。")}\n\n` +
        serverMessage;
    }
    if (product) {
      // 商品信息拼在消息背后（不显示在气泡）：商品图已作首帧，这里补文字信息供理解卖点
      serverMessage = `${serverMessage}\n\n${uiText("[选中商品信息（商品图见随附首帧，以图为商品外观唯一依据）]")}\n${product.brief}`;
    }

    const userMsg: ChatMessage = {
      id: nextId(),
      role: "user",
      text: content || (attachedVideo ? uiText("（拆解这条参考视频）") : uiText("（根据商品图制作带货短视频）")),
      image: attached,
      video: attachedVideo,
    };
    const aid = nextId();
    const afterSend = [...messages, userMsg, { id: aid, role: "assistant", text: "", parts: [] } as ChatMessage];
    // 初始化该会话的工作副本，后续流式都基于它（与当前视图无关）
    streamMsgsRef.current.set(cid, afterSend);
    setMessages(afterSend);
    persist(afterSend, cid, a);

    // 基于工作副本更新：内存副本 + 视图立即更新（廉价），持久化走节流（避免逐 token 全量写盘）
    const setWC = (next: ChatMessage[]) => {
      streamMsgsRef.current.set(cid, next);
      schedulePersist(next, cid, a);
      if (currentConvIdRef.current === cid) setMessages(next);
    };
    const patchLocal = (id: string, fn: (m: ChatMessage) => ChatMessage) =>
      setWC((streamMsgsRef.current.get(cid) ?? []).map((m) => (m.id === id ? fn(m) : m)));
    const pp = (fn: (parts: MsgPart[]) => MsgPart[]) =>
      patchLocal(aid, (m) => ({ ...m, parts: fn(m.parts ?? []) }));

    const handle = streamChat(
      {
        message: serverMessage,
        sessionId: cid,
        agentId: a,
        history: priorHistory,
        imageDataUrl: attached,
        scriptId: attachedScript,
      },
      (ev) => {
        // 实时流与断线恢复共用同一套 reducer（eventReducer.ts），保证两条路径产出的 parts 一致
        const { msgError, hitAsset, turnMs, addUsage } = ((): {
          msgError?: string;
          hitAsset: boolean;
          turnMs?: number;
          addUsage?: TokenUsage;
        } => {
          let r: { msgError?: string; hitAsset: boolean; turnMs?: number; addUsage?: TokenUsage } = {
            hitAsset: false,
          };
          pp((ps) => {
            const out = reduceEvent(ps, ev, putProducts);
            r = { msgError: out.msgError, hitAsset: out.hitAsset, turnMs: out.turnMs, addUsage: out.addUsage };
            return out.parts;
          });
          return r;
        })();
        if (msgError) patchLocal(aid, (m) => ({ ...m, error: msgError }));
        if (turnMs != null) patchLocal(aid, (m) => ({ ...m, ms: turnMs }));
        if (addUsage) patchLocal(aid, (m) => ({ ...m, usage: sumUsage(m.usage, addUsage) }));
        if (hitAsset) setAssetVersion((v) => v + 1);
      },
      (err) => {
        // 收尾先把节流中未落盘的最后一段强制写盘（下面 finish() 会删工作副本，不 flush 就丢）
        flushPersist(cid);
        // network error（非用户主动 abort）→ 用服务端已落盘的事件轨迹补全被中断的这一轮。
        // 服务端 turn 不因断线中止，仍在后台跑完并落盘；拉一次快照重放，缺就缺（不轮询）。
        const finish = () => {
          streamMsgsRef.current.delete(cid);
          handlesRef.current.delete(cid);
          setBusyConvs((prev) => {
            const n = new Set(prev);
            n.delete(cid);
            return n;
          });
        };
        if (err) {
          // 断流：保留「流式中」标记，交给 recoverFromServer 对账成功后再清（失败则下次打开重试）
          recoverFromServer(cid, a).finally(() => {
            // 恢复后若那轮仍无任何内容，才把错误显示出来（避免遮住已补全的内容）
            const msgs = streamMsgsRef.current.get(cid) ?? loadConv(cid)?.messages ?? [];
            const last = msgs[msgs.length - 1];
            const empty = !last?.parts?.length && !last?.text;
            if (empty) patchLocal(aid, (m) => ({ ...m, error: m.error ?? err.message }));
            finish();
          });
        } else {
          markStreaming(cid, false); // 正常收尾：清标记
          finish();
        }
      },
    );
    handlesRef.current.set(cid, handle);
  }

  /**
   * 断线恢复：用服务端落盘的事件轨迹重建整个会话消息列表（权威版本），覆盖本地残缺副本。
   * 按 turn 分组：每轮 = 一条 user 消息 + 用 reducer 重放事件得到的 assistant 消息。
   * 缺就缺（若服务端某轮还没跑完，拉到的是当前进度）。
   */
  /**
   * 重新挂载到服务端会话：先收到已落盘记录的回放，若那一轮仍在跑则继续收实时事件。
   * 刷新/断流后用它自愈——服务端 turn 不因客户端断开而中止，这里把断掉的那段接回来。
   */
  function recoverFromServer(cid: string, a: AgentId): Promise<void> {
    attachRef.current.get(cid)?.abort(); // 同一会话不重复挂载
    return new Promise<void>((resolve) => {
      const msgs: ChatMessage[] = [];
      let parts: MsgPart[] = [];
      let curIdx = -1; // 当前 assistant 消息在 msgs 里的下标
      let live = false; // 服务端那一轮仍在跑
      let dirty = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      // 回放阶段事件可能上万条，逐条 setState 会卡；节流成 ~80ms 一帧
      const render = () => {
        if (timer) return;
        timer = setTimeout(() => {
          timer = undefined;
          if (!dirty) return;
          dirty = false;
          streamMsgsRef.current.set(cid, msgs);
          if (currentConvIdRef.current === cid) setMessages([...msgs]);
        }, 80);
      };

      const handle = attachSession(
        cid,
        (rec) => {
          if (rec.t === "turn") {
            msgs.push({ id: nextId(), role: "user", text: rec.userText });
            parts = [];
            msgs.push({ id: nextId(), role: "assistant", text: "", parts });
            curIdx = msgs.length - 1;
            dirty = true;
            render();
            return;
          }
          if (rec.t === "live") {
            live = true;
            setBusyConvs((prev) => new Set(prev).add(cid)); // 顶部显示仍在生成
            return;
          }
          if (rec.t !== "ev" || curIdx < 0) return;
          const out = reduceEvent(parts, rec.data, putProducts);
          parts = out.parts;
          msgs[curIdx] = {
            ...msgs[curIdx],
            parts,
            error: out.msgError ?? msgs[curIdx].error,
            ms: out.turnMs ?? msgs[curIdx].ms,
            usage: out.addUsage ? sumUsage(msgs[curIdx].usage, out.addUsage) : msgs[curIdx].usage,
          };
          dirty = true;
          if (out.hitAsset) setAssetVersion((v) => v + 1);
          render();
        },
        () => {
          attachRef.current.delete(cid);
          if (timer) clearTimeout(timer);
          if (live) {
            setBusyConvs((prev) => {
              const n = new Set(prev);
              n.delete(cid);
              return n;
            });
          }
          if (msgs.length) {
            streamMsgsRef.current.set(cid, msgs);
            saveConv({ id: cid, agentId: a, title: deriveTitle(msgs), updatedAt: Date.now(), messages: msgs });
            if (currentConvIdRef.current === cid) setMessages([...msgs]);
            setAssetVersion((v) => v + 1);
            markStreaming(cid, false); // 已与服务端权威轨迹对账完成
          }
          resolve();
        },
      );
      attachRef.current.set(cid, handle);
    });
  }



  const curAgent = agents.find((a) => a.id === agentId);
  // 视频相关 UI（模型下拉、商品图/参考视频上传）只对「有视频工具」的智能体显示；
  // tools 为 null = 跟随租户已装全部，按有处理
  const isAigc = !curAgent?.tools || curAgent.tools.includes("generate_video");

  if (isAdminRoute && me?.isAdmin) return <Admin />;

  return (
    <div className={"app" + (navOpen ? " nav-open" : "") + (wsOpen ? " ws-open" : "")}>
      {/* 窄屏下两侧面板变抽屉，点遮罩关掉；宽屏 CSS 里隐藏遮罩、面板常驻 */}
      {navOpen || wsOpen ? (
        <button
          className="drawer-backdrop"
          aria-label={uiText("关闭面板")}
          onClick={() => {
            setNavOpen(false);
            setWsOpen(false);
          }}
        />
      ) : null}
      <Sidebar
        agents={agents}
        currentAgent={agentId}
        currentConvId={convId}
        version={navVersion}
        // 选了会话/新建后自动收起抽屉，否则窄屏上要多点一次遮罩才能看到对话
        onSelect={(a, c) => {
          setNavOpen(false);
          openConv(a, c);
        }}
        onSwitchAgent={switchAgent}
        onNew={(a) => {
          setNavOpen(false);
          onNew(a);
        }}
        onDelete={onDelete}
        onEditAgent={setAgentEditor}
        me={me}
        onOpenAdmin={() => (window.location.hash = "#/admin")}
        onOpenSkillHub={() => setSkillHubOpen(true)}
      />
      {skillHubOpen ? <HubPanel key={locale} isAdmin={!!me?.isAdmin} onClose={() => setSkillHubOpen(false)} /> : null}
      {productPickerOpen ? (
        <ProductPicker onPick={onPickProduct} onClose={() => setProductPickerOpen(false)} />
      ) : null}
      {scriptLibOpen ? (
        <ScriptLibrary
          onClose={() => setScriptLibOpen(false)}
          onUse={(s) => {
            setScript(s);
            setScriptLibOpen(false);
          }}
        />
      ) : null}
      {agentEditor ? (
        <AgentEditor
          def={agentEditor}
          onClose={() => setAgentEditor(undefined)}
          onSaved={setAgents}
        />
      ) : null}

      <div className="main">
        <header className="header">
          <div className="header-row">
            <button className="drawer-btn mobile-only" aria-label={uiText("会话列表")} onClick={() => setNavOpen(true)}>
              ☰
            </button>
            <div className="header-title">
              <div className="brand">{uiText(curAgent?.label ?? "AIGC智能体")}</div>
              <div className="subtitle">{uiText(DEFAULT_EMPTY.desc)}</div>
            </div>
            <div className="header-btns">
            <LanguageSelect />
              {/* narrow-only 比 mobile-only 早一档出现：两侧固定 288+400，
                  1180px 以下对话区就已经被压得没法看了，先收起次要的工作区面板 */}
              <button className="drawer-btn narrow-only" aria-label={uiText("工作区")} onClick={() => setWsOpen(true)}>
                ▤
              </button>
              {/* 前端样式自测：切到手机预览（套 iPhone 尺寸的同源 iframe，媒体查询真生效）。
                  已经在预览 iframe 里就不再显示，否则会在框内套框。 */}
              {!isFramed() ? (
                <button
                  className="resync-btn"
                  title={uiText("用 iPhone 尺寸预览（独立视口，响应式与真机一致）")}
                  onClick={() => {
                    setMode("phone");
                    location.reload();
                  }}
                >
                  📱<span className="btn-label"> {uiText("手机预览")}</span>
                </button>
              ) : null}
              {convId && messages.length ? (
                <button
                  className="resync-btn"
                  title={uiText("生成一条公开只读链接，任何人打开都能看到这通对话的完整轨迹")}
                  disabled={sharing}
                  onClick={async () => {
                    setSharing(true);
                    try {
                      const url = await createShare(convId, deriveTitle(messages), agentId);
                      await navigator.clipboard.writeText(url).catch(() => {});
                      setShareUrl(url);
                    } catch (e) {
                      setShareUrl(`${uiText("分享失败：")}${(e as Error)?.message ?? e}`);
                    } finally {
                      setSharing(false);
                    }
                  }}
                >
                  {sharing ? "⋯" : "↗"}
                  <span className="btn-label">{sharing ? uiText("生成中…") : uiText("分享")}</span>
                </button>
              ) : null}
              {convId && !busy ? (
                <button
                  className="resync-btn"
                  title={uiText("从服务端拉取完整轨迹，补全断流/卡顿导致本地缺失的内容")}
                  disabled={resyncing}
                  onClick={() => {
                    if (!convId) return;
                    setResyncing(true);
                    recoverFromServer(convId, agentId).finally(() => setResyncing(false));
                  }}
                >
                  {/* 窄屏只留图标：四个控件挤一行会把标题压没（.btn-label 在自适应块里隐藏） */}
                  {resyncing ? "⟳" : "↻"}
                  <span className="btn-label">{resyncing ? uiText("同步中…") : uiText("重新同步")}</span>
                </button>
              ) : null}
            </div>
          </div>
          {shareUrl ? (
            <div className="share-bar">
              <span className="share-bar-txt">{shareUrl.startsWith("http") ? uiText("链接已复制：") : ""}{shareUrl}</span>
              <button className="share-bar-x" onClick={() => setShareUrl(undefined)}>
                ×
              </button>
            </div>
          ) : null}
        </header>

        <div className="chat" ref={scrollRef} onScroll={onChatScroll}>
          {messages.length === 0 ? (
            <div className="empty">
              <h1>{uiText(DEFAULT_EMPTY.title)}</h1>
              <p>{uiText(DEFAULT_EMPTY.desc)}</p>
              <div className="examples">
                {DEFAULT_EMPTY.examples.map((ex) => (
                  <button key={uiText(ex)} className="example" onClick={() => send(uiText(ex))}>
                    {uiText(ex)}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((m, i) => (
              <Message
                key={m.id}
                m={m}
                streaming={busy && i === messages.length - 1}
                onSwitchScript={busy ? undefined : () => setPicker("switch")}
                onSend={busy ? undefined : (t) => send(t)}
              />
            ))
          )}
        </div>

        <div className="composer-wrap">
          {isAigc && script ? (
            <div className="script-chip">
              <span className="sc-ico">🎬</span>
              <span className="sc-k">{script.title}</span>
              <span className="sc-meta">
                {script.duration}s · {script.beats.map((b) => b.name).join("-")}
              </span>
              <button className="sc-swap" onClick={() => setPicker("attach")}>{uiText("更换")}</button>
              <button className="sc-x" title={uiText("不用剧本")} onClick={() => setScript(undefined)}>
                ×
              </button>
            </div>
          ) : null}
          {isAigc && image ? (
            <div className="attach-preview">
              <img src={image} alt={uiText("商品图")} />
              <button className="attach-remove" onClick={() => setImage(undefined)} title={uiText("移除")}>
                ×
              </button>
              <span className="attach-label">{uiText("商品首帧图已就绪")}</span>
            </div>
          ) : null}
          {isAigc && video ? (
            <div className="attach-preview">
              <video src={video} muted playsInline />
              <button className="attach-remove" onClick={() => setVideo(undefined)} title={uiText("移除")}>
                ×
              </button>
              <span className="attach-label">{uiText("待拆解视频已就绪 —— 输入你的需求后发送（会先自动拆解它）")}</span>
            </div>
          ) : null}
          {isAigc && vidBusy ? (
            <div className="attach-label ref-video-chip">{uiText("视频上传中…")}</div>
          ) : null}
          {selectedSkill ? (
            <div className="attach-preview skill-chip">
              <button className="attach-remove" onClick={() => setSelectedSkill(undefined)} title={uiText("取消")}>
                ×
              </button>
              <span className="attach-label">{uiText("做同款：")}<b>{selectedSkill}</b> {uiText("—— 输入需求后发送")}</span>
            </div>
          ) : null}
          {selectedProduct ? (
            <div className="attach-preview skill-chip">
              <button className="attach-remove" onClick={() => setSelectedProduct(undefined)} title={uiText("取消")}>
                ×
              </button>
              <span className="attach-label">{uiText("已选商品：")}<b>{selectedProduct.label}</b> {uiText("—— 商品信息与图会随消息一起发")}</span>
            </div>
          ) : null}
          {isAigc && !script ? (
            <div className="script-hint">{uiText("未指定剧本 —— 发送后 AI 会按商品自动匹配，并在对话里告诉你用了哪条")}</div>
          ) : null}
          {imgErr ? <div className="attach-err">{imgErr}</div> : null}

          {isAigc ? (
            <div className="composer-actions">
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                style={{ display: "none" }}
                onChange={(e) => onPickFile(e.target.files?.[0] ?? undefined)}
              />
              <button className="attach-btn" title={uiText("上传商品图")} onClick={() => fileRef.current?.click()}>{uiText("+ 商品图")}</button>
              <input
                ref={videoRef}
                type="file"
                accept="video/*"
                style={{ display: "none" }}
                onChange={(e) => onPickVideo(e.target.files?.[0] ?? undefined)}
              />
              <button
                className="attach-btn"
                title={uiText("上传视频，自动拆解它的结构套路供复刻")}
                disabled={vidBusy}
                onClick={() => videoRef.current?.click()}
              >
                {vidBusy ? uiText("拆解中…") : uiText("+ 拆解视频")}
              </button>
              <button
                className="attach-btn"
                title={uiText("搜索商品，选中后把商品信息与图片带进对话框")}
                onClick={() => setProductPickerOpen(true)}
              >{uiText("选商品")}</button>
              <div className="attach-anchor">
                <button
                  className={`attach-btn${script ? " on" : ""}`}
                  title={uiText("打开剧本库，指定这次用哪条剧本；不选则由 AI 按商品自动匹配")}
                  onClick={() => setScriptLibOpen(true)}
                >{uiText("剧本库")}</button>
                {picker ? (
                  <ScriptPicker
                    contextText={input}
                    backend={curAgent?.videoBackend}
                    onClose={() => setPicker(undefined)}
                    onBrowseAll={() => {
                      setPicker(undefined);
                      setScriptLibOpen(true);
                    }}
                    onPick={(s) => {
                      const mode = picker;
                      setPicker(undefined);
                      if (mode === "switch") {
                        // 从回执卡换剧本：直接补发重做指令
                        send(`${uiText("改用「")}${s.title}${uiText("」这条剧本重做")}`, { scriptId: s.name });
                      } else {
                        setScript(s);
                      }
                    }}
                  />
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="composer">
            {/* 打 `/` 唤出技能补全。菜单自己在 window 上 capture 键盘（见 SlashSkills），
                所以下面 textarea 的 Enter=发送不会把 `/food` 当消息发出去 */}
            {slash != null ? (
              <SlashSkills key={locale}
                query={slash}
                onPick={(name) => {
                  setSelectedSkill(name);
                  setInput(""); // 把 `/xxx` 从输入框清掉：它是指令不是内容
                }}
                onClose={() => setInput("")}
              />
            ) : null}
            <textarea
              value={input}
              placeholder={
                isAigc ? uiText("描述商品卖点与人设…（打 / 选技能）") : uiText("说说你想让它做什么…（打 / 选技能）")
              }
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send(input);
                }
              }}
              rows={2}
            />
            {busy ? (
              <button className="send stop" onClick={stop} title={uiText("停止本次生成")}>{uiText("停止")}</button>
            ) : (
              <button
                className="send"
                disabled={!input.trim() && !image && !video}
                onClick={() => send(input)}
              >{uiText("发送")}</button>
            )}
          </div>
        </div>
      </div>

      <WorkspacePanel refreshKey={assetVersion} />
    </div>
  );
}
