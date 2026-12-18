import { t as uiText } from "../locale";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ChatMessage, MsgPart, VideoResult, WorkflowNodeState } from "../types";
import { renderHtml, withBase, withHtmlMediaBase, type MatchedScript } from "../api";
import { getProduct } from "../productStore";
import { parseDirectives, type CardData, type CmpRow, type DirectiveName, type MoreData } from "../directives";
import { ScriptTimeline } from "./ScriptTimeline";

const IMG_URL = /\.(png|jpe?g|gif|webp|avif)(\?|$)/i;

/** mdast 节点：只用得上这三个字段，不引 @types/mdast */
type MdNode = { type: string; value?: string; children?: MdNode[] };

/** 保留消息文本的单换行，同时维持 Markdown 块级结构。 */
function remarkSoftBreaks() {
  return (tree: MdNode) => {
    const walk = (node: MdNode) => {
      if (!node.children) return;
      const out: MdNode[] = [];
      for (const child of node.children) {
        if (child.type === "text" && child.value?.includes("\n")) {
          child.value.split("\n").forEach((seg, i) => {
            if (i) out.push({ type: "break" });
            if (seg) out.push({ type: "text", value: seg });
          });
        } else {
          walk(child);
          out.push(child);
        }
      }
      node.children = out;
    };
    walk(tree);
  };
}

/** 统一的 remark 插件表：两处 ReactMarkdown 共用，免得改了一处漏另一处 */
const REMARK_PLUGINS = [remarkGfm, remarkSoftBreaks];

/** markdown 里的链接：图片 URL 渲染成图，其余照常链接 */
function MdAnchor({ href, children }: { href?: string; children?: ReactNode }) {
  if (href && IMG_URL.test(href)) {
    return <img src={href} alt="" loading="lazy" />;
  }
  return (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

/** ```html 代码块：沙箱预览 + 「渲染为视频」；其余代码照常渲染 */
function MdCode({ className, children }: { className?: string; children?: ReactNode }) {
  const lang = /language-(\w+)/.exec(className || "")?.[1];
  const code = String(children ?? "");
  if (lang === "html" && /<\s*(html|body|div|section|style|script)/i.test(code)) {
    return <HtmlPreview html={code} />;
  }
  return <code className={className}>{children}</code>;
}

function HtmlPreview({ html }: { html: string }) {
  const [videoUrl, setVideoUrl] = useState<string>();
  const [rendering, setRendering] = useState(false);
  const [err, setErr] = useState<string>();
  const [showCode, setShowCode] = useState(false);
  // 预览 iframe 是 sandbox=allow-scripts（opaque 源，无 allow-same-origin）：启用身份验证时它内部
  // 对 /media 的请求带不上身份 cookie → 401 空白。故在**父页面**（同源、有身份）把 HTML 里引用的
  // /media 资源 fetch 下来转 data URI 内联，既绕开 iframe 鉴权、也绕开子路径 base。取不到的回退补 base。
  const [previewHtml, setPreviewHtml] = useState<string>(() => withHtmlMediaBase(html));
  useEffect(() => {
    let cancelled = false;
    const urls = Array.from(
      new Set(html.match(/\/media\/[\w./-]+\.(?:png|jpe?g|webp|gif|mp4|webm)/gi) ?? []),
    );
    if (!urls.length) {
      setPreviewHtml(withHtmlMediaBase(html));
      return;
    }
    (async () => {
      const pairs = await Promise.all(
        urls.map(async (u) => {
          try {
            const res = await fetch(withBase(u));
            if (!res.ok) return [u, null] as const;
            const blob = await res.blob();
            const data = await new Promise<string>((resolve, reject) => {
              const fr = new FileReader();
              fr.onload = () => resolve(fr.result as string);
              fr.onerror = () => reject(fr.error);
              fr.readAsDataURL(blob);
            });
            return [u, data] as const;
          } catch {
            return [u, null] as const;
          }
        }),
      );
      if (cancelled) return;
      let out = html;
      for (const [u, data] of pairs) if (data) out = out.split(u).join(data);
      setPreviewHtml(withHtmlMediaBase(out)); // 内联成功的已换 data URI；未取到的补 base 兜底
    })();
    return () => {
      cancelled = true;
    };
  }, [html]);

  async function doRender() {
    setRendering(true);
    setErr(undefined);
    try {
      const r = await renderHtml(html);
      if (r.error) setErr(r.error);
      else setVideoUrl(r.videoUrl);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setRendering(false);
    }
  }

  return (
    <div className="html-preview">
      <iframe
        className="html-preview-frame"
        sandbox="allow-scripts"
        srcDoc={previewHtml}
        title={uiText("HTML 预览")}
      />
      <div className="html-preview-bar">
        <button onClick={doRender} disabled={rendering}>
          {rendering ? uiText("渲染中…（约 20s）") : uiText("🎬 渲染为视频")}
        </button>
        <button className="ghost" onClick={() => setShowCode((s) => !s)}>
          {showCode ? uiText("隐藏代码") : uiText("查看代码")}
        </button>
      </div>
      {err ? <div className="error-card">⚠ {err}</div> : null}
      {videoUrl ? (
        <video className="html-preview-video" src={videoUrl} controls playsInline />
      ) : null}
      {showCode ? (
        <pre className="html-preview-code">
          <code>{html}</code>
        </pre>
      ) : null}
    </div>
  );
}

const MD_COMPONENTS = { a: MdAnchor, code: MdCode };

/** 单品推荐卡（网格瓦片）：真实数据按 itemId 查库，pitch/tags 用 agent 蒸馏字段 */
function ProductCard({
  id,
  pitch,
  tags,
  layout,
}: {
  id: string;
  pitch?: string;
  tags?: string[];
  /** "h" = 横排卡片（单品）。老协议下文案在卡片上方，那种情况 directives 不会传 pitch/tags */
  layout?: "h";
}) {
  const p = getProduct(id);
  // 快照没覆盖到（本次改动之前的老会话 / 超出条数上限）→ 提示可回服务端轨迹补全
  if (!p) return <div className="pc-missing">{uiText("商品")} {id} {uiText("明细未加载 —— 点右上角「↻ 重新同步」可补全")}</div>;
  const horiz = layout === "h";
  return (
    <a className={horiz ? "pc pc-h" : "pc"} href={p.link} target="_blank" rel="noreferrer" title={p.title}>
      <div className="pc-media">
        {p.mainImage ? <img src={p.mainImage} alt={p.title} loading="lazy" /> : <span className="pc-noimg">{uiText("无图")}</span>}
      </div>
      <div className="pc-info">
        <div className="pc-title">{p.title}</div>
        <div className="pc-price">
          <span className="pc-now">¥{p.price ?? "-"}</span>
          {p.originalPrice ? <span className="pc-old">¥{p.originalPrice}</span> : null}
          {p.commentCount ? (
            <span className="pc-rate" title={`${uiText("好评")} ${p.commentCount}`}>
              ♥{p.commentCount}
            </span>
          ) : null}
        </div>
        {pitch ? <div className="pc-pitch">{pitch}</div> : null}
        {tags?.length ? (
          <div className="pc-tags">
            {tags.slice(0, 3).map((t, i) => (
              <span className="pc-tag" key={i}>
                {t}
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </a>
  );
}

/**
 * 「查看更多」卡：**默认是一颗折叠按钮**，点开才铺商品。
 *
 * 默认折叠是因为它本来就是二级入口——技能侧每个页签放 3–15 个、宁多勿少，
 * 一上来全铺出来会把真正的推荐（商品卡那 2–4 件）挤到屏幕外，主次颠倒。
 *
 * 展开后的网格**直接复用 `.product-list`**，不要另起类名：商品卡的样式全挂在
 * `.product-list .pc` 这种两级选择器上提权（见 styles.css 里的说明——单类名会被
 * `.markdown img` 的 max-width:240px / object-fit:contain 打回原形，图片撑开导致卡片重叠）。
 * 换个父容器就等于把那一整套样式全丢了。
 *
 * 只渲染 productStore 里查得到的商品，查不到的跳过而不是显示占位——
 * 技能侧每页签给到 15 个，其中有些没进过商品库（快照上限或跨会话恢复），
 * 一屏「明细未加载」比不展示更糟；整组都查不到才整块降级。
 */
function MoreCard({ title, groups }: MoreData) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState(0);
  const usable = groups.map((g) => ({ ...g, ids: g.ids.filter((id) => getProduct(id)) })).filter((g) => g.ids.length);
  if (!usable.length) return null; // 一件都查不到：静默不出，别拿「未加载」占地方
  const total = usable.reduce((s, g) => s + g.ids.length, 0);
  if (!open) {
    return (
      <button className="more-toggle" onClick={() => setOpen(true)}>
        {title}
        <span className="more-n">{total} {uiText("件")}</span>
        <span className="more-chev">▾</span>
      </button>
    );
  }
  const cur = usable[Math.min(tab, usable.length - 1)];
  return (
    <div className="more-card">
      <button className="more-head" onClick={() => setOpen(false)}>
        {title}
        <span className="more-n">{total} {uiText("件")}</span>
        <span className="more-chev more-chev-up">▾</span>
      </button>
      {usable.length > 1 ? (
        <div className="more-tabs">
          {usable.map((g, i) => (
            <button
              key={g.tag + i}
              className={i === Math.min(tab, usable.length - 1) ? "more-tab more-tab-on" : "more-tab"}
              onClick={() => setTab(i)}
            >
              {g.tag || `${uiText("方向")}${i + 1}`}
              <span className="more-n">{g.ids.length}</span>
            </button>
          ))}
        </div>
      ) : null}
      <div className="product-list more-list">
        {cur.ids.map((id) => (
          <ProductCard key={id} id={id} />
        ))}
      </div>
    </div>
  );
}

/** 展开后先铺几张卡；再多折起来——一次检索常回十几条，一轮还可能并行好几次 */
const PRODUCT_PREVIEW = 6;

/**
 * 工具气泡展开后的商品卡网格：把 search_products 的结果渲染成图/标题/价格，
 * 原始 JSON 文本仍保留在同级的「工具返回」折叠里。气泡收起时整块不渲染。
 */
function ToolProducts({ ids }: { ids: string[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? ids : ids.slice(0, PRODUCT_PREVIEW);
  const rest = ids.length - shown.length;
  return (
    <div className="tool-products">
      <div className="product-list">
        {shown.map((id) => (
          <ProductCard key={id} id={id} />
        ))}
      </div>
      {rest > 0 ? (
        <button className="tp-more" onClick={() => setAll(true)}>{uiText("展开其余")} {rest} {uiText("个")}</button>
      ) : null}
    </div>
  );
}

/** 多品对比表：商品身份/价格/好评来自商品库，对比维度由 agent 给（rows），pick=首选那列高亮 */
function CompareTable({ ids, rows, pick }: { ids: string[]; rows?: CmpRow[]; pick?: string }) {
  const items = ids.map((id) => ({ id, p: getProduct(id) }));
  if (!items.some((it) => it.p)) return <div className="pc-missing">{uiText("对比商品明细未加载")}</div>;
  const cell = (i: number, v?: string[]) => v?.[i] ?? "—";
  return (
    <div className="cmp">
      <table className="cmp-table">
        <thead>
          <tr>
            <th className="cmp-corner" />
            {items.map(({ id, p }) => (
              <th key={id} className={id === pick ? "cmp-col cmp-col-pick" : "cmp-col"}>
                {id === pick ? <div className="cmp-badge">{uiText("首选")}</div> : null}
                {p?.mainImage ? <img className="cmp-thumb" src={p.mainImage} alt={p.title} loading="lazy" /> : null}
                <div className="cmp-name">{p?.title ?? `${uiText("商品")} ${id}`}</div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th>{uiText("价格")}</th>
            {items.map(({ id, p }) => (
              <td key={id} className={id === pick ? "cmp-pick" : undefined}>
                <span className="pc-now">¥{p?.price ?? "-"}</span>
                {p?.originalPrice ? <span className="pc-old">¥{p.originalPrice}</span> : null}
              </td>
            ))}
          </tr>
          <tr>
            <th>{uiText("好评")}</th>
            {items.map(({ id, p }) => (
              <td key={id} className={id === pick ? "cmp-pick" : undefined}>
                {p?.commentCount ? `♥${p.commentCount}` : "—"}
              </td>
            ))}
          </tr>
          {(rows ?? []).map((r, ri) => (
            <tr key={ri}>
              <th>{r.k}</th>
              {items.map(({ id }, i) => (
                <td key={id} className={id === pick ? "cmp-pick" : undefined}>
                  {cell(i, r.v)}
                </td>
              ))}
            </tr>
          ))}
          <tr className="cmp-actions">
            <th />
            {items.map(({ id, p }) => (
              <td key={id} className={id === pick ? "cmp-pick" : undefined}>
                {p?.link ? (
                  <a className="cmp-buy" href={p.link} target="_blank" rel="noreferrer">{uiText("去看看 ›")}</a>
                ) : null}
              </td>
            ))}
          </tr>
        </tbody>
      </table>
    </div>
  );
}

/** 追问 chips：点一下把该选项当成用户回复直接发出去（onSend 缺省时降级为纯展示） */
/**
 * 选择器卡：真实 App 里点开是商品/店铺选择面板，本地前端没有那层，
 * 就明确告诉用户"轮到你挑了"——总好过整块静默消失（那样用户和排查的人都看不出发生过什么）。
 */
function SelectorHint({ hint }: { hint: string }) {
  return (
    <div className="ask">
      <div className="ask-q">{hint}</div>
      <div className="pc-missing">{uiText("请在聊天输入框上方点击「选商品」。")}</div>
    </div>
  );
}

function AskChips({ q, options, onSend }: { q: string; options: string[]; onSend?: (text: string) => void }) {
  return (
    <div className="ask">
      {/* 没有问句就不占这一行：模型没写 q 时，硬塞一句默认问句反而像模板 */}
      {q ? <div className="ask-q">{q}</div> : null}
      <div className="ask-opts">
        {options.map((o, i) => (
          <button key={i} className="ask-chip" disabled={!onSend} onClick={() => onSend?.(o)}>
            {o}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * 卡片占位骨架：指令开了头、载荷还没吐完时先站住位置，
 * 免得半截 JSON 刷在屏幕上、卡片出现时又整段跳动。
 */
/**
 * 卡片类型角标的开关。**默认开**——这个前端主要是拿来看轨迹、查协议的，
 * 卡角那行 `table_card` 正是每次排查都要翻事件日志才能拿到的信息。
 *
 * 关掉：地址栏加 `?cardtype=0`；再打开：`?cardtype=1`。选择存进 localStorage，
 * 之后翻会话、点分享链接都还在，不用每次挂参数。
 *
 * **两处都认 query**：路由是 hash 式的（`#/s/<token>`），参数挂在 `#` 前
 * （`?cardtype=0#/s/xxx`）走 location.search，挂在 `#` 后（`#/s/xxx?cardtype=0`）
 * 就只在 hash 里。只认一处，另一种写法会静默失效，而人两种都会写。
 *
 * 模块级只算一次 → 改开关要刷新页面。这是有意的：换 URL 参数本来就会刷新，
 * 做成响应式反而要把开关一路透传进每个渲染函数，不值。
 */
const SHOW_CARD_TYPE = (() => {
  try {
    const hq = location.hash.indexOf("?");
    const q =
      new URLSearchParams(location.search).get("cardtype") ??
      (hq >= 0 ? new URLSearchParams(location.hash.slice(hq)).get("cardtype") : null);
    if (q != null) {
      localStorage.setItem("cardtype", q === "0" ? "0" : "1");
      return q !== "0";
    }
    // 默认开：只有显式关过（存了 "0"）才不显示
    return localStorage.getItem("cardtype") !== "0";
  } catch {
    // 无痕模式 / 禁用站点数据时 localStorage 会抛，别让一个调试角标把整条消息炸掉
    return true;
  }
})();

/**
 * 给卡片套一层定位壳、右上角挂原始卡型。
 *
 * 角标挂在**外壳**而不是卡片内部：`.more-card` 带 `overflow:hidden`，
 * 挂进去会被裁掉一半；套壳对所有卡型都成立，也不用改各组件的签名。
 *
 * 开关关着时**连壳都不套**——DOM 与改动前逐字节一致。
 * 手写的 `::product{...}`（不走新协议）没有 t，同样不套。
 */
function WithType({ t, children }: { t?: string; children: ReactNode }) {
  if (!SHOW_CARD_TYPE || !t) return <>{children}</>;
  return (
    <div className="ctype-host">
      <span className="ctype" title={`${uiText("模型侧卡型：")}${t}`}>
        {t}
      </span>
      {children}
    </div>
  );
}

function CardSkeleton({ name }: { name: DirectiveName }) {
  const label = name === "ask" ? uiText("选项") : name === "compare" ? uiText("对比表") : name === "more" ? uiText("更多商品") : uiText("商品卡");
  return (
    <div className={`sk sk-${name}`} aria-label={`${label}${uiText("加载中")}`}>
      <span className="sk-dot" />
      <span className="sk-dot" />
      <span className="sk-dot" />
      <span className="sk-txt">{label}{uiText("生成中…")}</span>
    </div>
  );
}

/**
 * 助手文本 → React 节点：指令解析见 directives.ts，这里只管渲染。
 * `streaming` 决定未闭合指令怎么处理：流still在跑 → 占位；已收尾 → 原样显示 raw
 * （模型被截断时不能静默吞掉内容）。
 */
function renderRichText(text: string, onSend?: (t: string) => void, streaming = false): ReactNode[] {
  const tokens = parseDirectives(text);
  const out: ReactNode[] = [];
  let key = 0;
  let group: CardData[] = [];
  const flush = () => {
    if (!group.length) return;
    const g = group;
    group = [];
    // 新协议的卡一张一行（横排）；老协议维持竖排网格。两者混不到一组：分组按块序号切，
    // 不再依赖「每张卡上方都有前置文案」这个不保真的前提（模型偶尔连着出两张卡、中间一个字没有）。
    const horiz = g.every((d) => d.layout === "h");
    out.push(
      // 一组连续商品卡来自同一张 product_list_card，卡型取首个即可
      <WithType t={g[0]?.t} key={key++}>
        <div className={horiz ? "product-list product-list-h" : "product-list"}>
          {g.map((d, i) => (
            <ProductCard key={i} id={d.id} pitch={d.pitch} tags={d.tags} layout={d.layout} />
          ))}
        </div>
      </WithType>,
    );
  };
  for (const t of tokens) {
    if (t.kind === "product") {
      // 换了一个 <<<JSON>>> 块就断开：一个虚线框 = 模型侧的一张卡，
      // 这样 product_list_card（一框 N 件）和 product_single_card（一框 1 件）一眼能分开。
      if (group.length && group[0].b !== t.data.b) flush();
      group.push(t.data);
      continue;
    }
    if (t.kind === "compare") {
      flush();
      out.push(
        <WithType t={t.data.t} key={key++}>
          <CompareTable ids={t.data.ids} rows={t.data.rows} pick={t.data.pick} />
        </WithType>,
      );
      continue;
    }
    if (t.kind === "ask") {
      flush();
      out.push(
        <WithType t={t.data.t} key={key++}>
          <AskChips q={t.data.q} options={t.data.options} onSend={onSend} />
        </WithType>,
      );
      continue;
    }
    if (t.kind === "select") {
      flush();
      out.push(
        // 选择器卡的 `kind` 本身就是模型侧卡型，不用另存一份 t
        <WithType t={t.data.kind} key={key++}>
          <SelectorHint hint={t.data.hint} />
        </WithType>,
      );
      continue;
    }
    if (t.kind === "more") {
      flush();
      out.push(
        <WithType t={t.data.t} key={key++}>
          <MoreCard title={t.data.title} groups={t.data.groups} />
        </WithType>,
      );
      continue;
    }
    if (t.kind === "pending") {
      // 还在流：占位。已收尾却仍未闭合（模型被截断）：原样显示，不静默吞内容
      if (streaming) {
        flush();
        out.push(<CardSkeleton key={key++} name={t.name} />);
      } else if (t.raw.trim()) {
        flush();
        out.push(
          <ReactMarkdown key={key++} remarkPlugins={REMARK_PLUGINS} components={MD_COMPONENTS}>
            {t.raw}
          </ReactMarkdown>,
        );
      }
      continue;
    }
    if (t.text.trim() === "") continue; // 卡之间的空白：吸收进同一组
    flush();
    out.push(
      <ReactMarkdown key={key++} remarkPlugins={REMARK_PLUGINS} components={MD_COMPONENTS}>
        {t.text}
      </ReactMarkdown>,
    );
  }
  flush();
  return out;
}

export function Message({
  m,
  streaming = false,
  onSwitchScript,
  onSend,
}: {
  m: ChatMessage;
  streaming?: boolean;
  /** 回执卡上的「换个剧本」：打开选择弹层，选完由 App 补发一条重做指令 */
  onSwitchScript?: () => void;
  /** ::ask 的选项被点击 → 当作用户回复直接发出；忙碌时不传（chips 自动禁用） */
  onSend?: (text: string) => void;
}) {
  if (m.role === "user") {
    return (
      <div className="msg msg-user">
        <div className="bubble">
          {m.image ? <img className="user-image" src={m.image} alt={uiText("商品图")} /> : null}
          {m.video ? <video className="user-video" src={m.video} controls playsInline /> : null}
          <span>{m.text}</span>
        </div>
      </div>
    );
  }

  const parts = m.parts ?? [];
  const empty = parts.length === 0 && !m.error;
  // 连续的工具调用并成一组渲染：一轮里常有好几个并行调用，一个一个气泡摞着
  // 会把过程性内容铺满整屏，把真正的回复挤到看不见。单个的仍按原样渲染。
  const blocks = groupParts(parts);
  return (
    <div className="msg msg-assistant">
      <div className="avatar">{uiText("天目")}</div>
      <div className="assistant-body">
        {empty ? <div className="assistant-text dim">{uiText("思考中…")}</div> : null}
        {blocks.map((b, i) =>
          b.kind === "toolRun" ? (
            <ToolGroup key={i} items={b.items} />
          ) : (
            <Part
              key={i}
              p={b.part}
              active={streaming && b.index === parts.length - 1}
              onSwitchScript={onSwitchScript}
              onSend={onSend}
            />
          ),
        )}
        {m.error ? <div className="error-card">⚠ {m.error}</div> : null}
        {!streaming && m.ms && fmtMs(m.ms) ? (
          <div className="turn-meta">
            <span>{uiText("本轮共")} {fmtMs(m.ms)}
              {usageBadge(m.usage) ? (
                <span className="turn-tok" title={usageBadge(m.usage)!.title}>
                  {" · "}
                  {usageBadge(m.usage)!.text}
                </span>
              ) : null}
            </span>
            <TurnTimeline parts={parts} totalMs={m.ms} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function Part({
  p,
  active = false,
  onSwitchScript,
  onSend,
}: {
  p: MsgPart;
  active?: boolean;
  onSwitchScript?: () => void;
  onSend?: (text: string) => void;
}) {
  if (p.kind === "thinking")
    return <Collapsible label={uiText("思考过程")} text={p.text} active={active} ms={p.ms} ttftMs={p.ttftMs} />;
  if (p.kind === "text") {
    if (!p.text) return null;
    // 正文这段没有任何 header 可挂，耗时只能尾随一行
    const dur = fmtMs(p.ms);
    const ttft = fmtMs(p.ttftMs);
    const tok = usageBadge(p.usage);
    return (
      <>
        {/* active=本条消息的最后一段且仍在流 → 未闭合指令走占位而非原样文本 */}
        <div className="assistant-text markdown">{renderRichText(p.text, onSend, active)}</div>
        {dur ? (
          <div className="part-meta">{uiText("回复")} {dur}
            {ttft ? ` ${uiText("· 首字")} ${ttft}` : ""}
            {tok ? <span title={tok.title}>{` · ${tok.text}`}</span> : null}
          </div>
        ) : null}
      </>
    );
  }
  if (p.kind === "script") return <ScriptReceipt s={p.script} onSwitch={onSwitchScript} />;
  return <ToolStep p={p} />;
}

const CONF_LABEL: Record<string, string> = { high: "高置信", medium: "推测", low: "近似" };

/**
 * 「已匹配剧本」回执卡。
 *
 * 自动匹配如果是静默的，商家永远不知道视频按什么逻辑拍的，出了问题也无从调整。
 * 所以匹配结果必须落成一张卡：用了哪条、凭什么、以及一键推翻。
 */
function ScriptReceipt({ s, onSwitch }: { s: MatchedScript; onSwitch?: () => void }) {
  // 没匹配上：诚实说没有专属剧本，别假装匹配成功
  if (!s.matched) {
    return (
      <div className="sr-card sr-miss">
        <div className="sr-hd">
          <span>🎬</span>
          <b>{uiText("没有找到专属剧本")}{s.categoryHint ? `（${s.categoryHint}）` : ""}</b>
          <span className="sr-badge low">{uiText("通用范式")}</span>
        </div>
        <p className="sr-why">{s.reason} {uiText("已回落通用带货范式，效果可能不如类目剧本贴合。")}</p>
        {onSwitch ? (
          <div className="sr-acts">
            <button className="sr-btn" onClick={onSwitch}>{uiText("手动指定剧本")}</button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="sr-card">
      <div className="sr-hd">
        <span>🎬</span>
        <b>{uiText("已匹配剧本：")}{s.title}</b>
        {s.confidence ? (
          <span className={`sr-badge ${s.confidence}`}>{uiText(CONF_LABEL[s.confidence] ?? s.confidence)}</span>
        ) : null}
      </div>
      <p className="sr-why">
        {s.reason}
        {s.category?.length ? `　·　${s.category.join(" / ")}` : ""}
        {s.duration ? `　·　${s.duration}s` : ""}
      </p>
      {s.beats?.length ? <ScriptTimeline beats={s.beats} size="md" /> : null}
      {onSwitch ? (
        <div className="sr-acts">
          <button className="sr-btn" onClick={onSwitch}>{uiText("换个剧本")}</button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * 耗时格式化：秒以下给毫秒（不然全是 0.0s），一分钟以上给 m+s。
 * 耗时由服务端算好随事件落盘，重放与实时是同一组数字（见 server/src/turnTiming.ts）。
 */
export function fmtMs(ms?: number): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m${Math.round((ms % 60_000) / 1000)}s`;
}

/** token 数收窄显示：1234→1.2k。徽章位置窄，写全数字会把耗时挤掉 */
export function fmtTok(n?: number): string | null {
  if (n == null || !Number.isFinite(n) || n < 0) return null;
  return n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
}

/** 并列显示输入和输出用量，缓存读取、思考分别计入对应分项。 */
export function usageBadge(u?: import("../types").TokenUsage): { text: string; title: string } | null {
  if (!u) return null;
  const seg = [`${uiText("入")} ${fmtTok(u.input)}`];
  if (u.cacheRead) seg.push(`${uiText("缓存")} ${fmtTok(u.cacheRead)}`);
  seg.push(u.reasoning ? `${uiText("出")} ${fmtTok(u.output)}${uiText("(思考")} ${fmtTok(u.reasoning)})` : `${uiText("出")} ${fmtTok(u.output)}`);
  const title = [
    `${uiText("输入（本次新增，计费）")}${u.input}`,
    u.cacheRead ? `${uiText("缓存命中（复用上下文，计价更低）")}${u.cacheRead}` : "",
    u.cacheRead ? `${uiText("模型实际看到的上下文")} ${u.input + u.cacheRead}${uiText("（入 + 缓存）")}` : "",
    `${uiText("输出（模型生成）")}${u.output}`,
    u.reasoning ? `${uiText("其中思考")} ${u.reasoning}${uiText("（是输出的一部分，不另计）")}` : "",
    u.total ? `${uiText("合计")} ${u.total}` : "",
  ].filter(Boolean).join("\n");
  return { text: seg.join(" "), title };
}

const SEG_LABEL = { thinking: "思考", text: "回复", tool: "工具" } as const;

/** 根据工具起止时间展示每轮耗时，支持并行调用。 */
function TurnTimeline({ parts, totalMs }: { parts: MsgPart[]; totalMs: number }) {
  type Seg = { kind: "thinking" | "text" | "tool"; start: number; end: number; items: string[] };

  const segs: Seg[] = [];
  for (const p of parts) {
    if (p.kind === "script") continue;
    if (p.ms == null || p.atMs == null) continue;
    const label = p.kind === "tool" ? toolLabel(p.tool) : uiText(SEG_LABEL[p.kind]);
    segs.push({
      kind: p.kind === "tool" ? "tool" : p.kind,
      start: Math.max(0, p.atMs - p.ms),
      end: p.atMs,
      items: [label],
    });
  }
  if (segs.length < 2) return null; // 一段没什么可比的，不占地方

  segs.sort((a, b) => a.start - b.start || a.end - b.end);

  // 并行工具合并成一块（单行画不出重叠；合并后宽度正好是这批工具的墙钟时间）
  const merged: Seg[] = [];
  for (const s of segs) {
    const last = merged[merged.length - 1];
    if (last && last.kind === "tool" && s.kind === "tool" && s.start < last.end) {
      last.end = Math.max(last.end, s.end);
      last.items.push(...s.items);
      continue;
    }
    // 残余重叠（理论上不该有）直接裁掉，保证不越界
    merged.push(last ? { ...s, start: Math.max(s.start, last.end) } : s);
  }

  const pct = (v: number) => `${Math.max(0, Math.min(100, (v / totalMs) * 100))}%`;
  return (
    <div className="turn-timeline" role="img" aria-label={uiText("本轮各阶段耗时分布")}>
      {merged.map((s, i) => {
        const w = s.end - s.start;
        if (w <= 0) return null;
        const name =
          s.kind === "tool" && s.items.length > 1
            ? `${uiText("并行")} ${s.items.length} ${uiText("个工具：")}${s.items.join(uiText("、"))}`
            : s.items[0];
        return (
          <div
            key={i}
            className={`tl-seg tl-${s.kind}`}
            style={{ left: pct(s.start), width: pct(w) }}
            title={`${name} · ${fmtMs(w)}`}
          />
        );
      })}
    </div>
  );
}

function Collapsible({
  label,
  text,
  active = false,
  ms,
  ttftMs,
}: {
  label: string;
  text: string;
  active?: boolean;
  ms?: number;
  /** 首字延迟：有思考的轮里它落在思考段（模型吐出的第一个字就是思考） */
  ttftMs?: number;
}) {
  const [open, setOpen] = useState(false);
  const ttft = fmtMs(ttftMs);
  const dur = fmtMs(ms) ? `${fmtMs(ms)}${ttft ? ` ${uiText("· 首字")} ${ttft}` : ""}` : null;
  // 历史会话里思考正文被 store.trimMessage 清空（只留耗时的壳）→ 没内容就别给展开箭头
  const expandable = !!text;
  return (
    <div className="thinking">
      <button
        className="thinking-toggle tool-toggle"
        disabled={!expandable}
        onClick={() => expandable && setOpen((v) => !v)}
      >
        <span>
          {expandable ? (open ? "▾" : "▸") : "·"} {label}
        </span>
        {active ? (
          <span className="ts-badge running">
            <span className="spinner" /> {uiText("进行中")}</span>
        ) : dur ? (
          <span className="ts-dur">{dur}</span>
        ) : null}
      </button>
      {open && expandable ? <pre className="thinking-body">{text}</pre> : null}
    </div>
  );
}

const TOOL_LABEL: Record<string, string> = {
  generate_video: "生成视频",
  generate_image: "生成图片",
  generate_audio: "生成语音",
  search_products: "商品搜索",
  analyze_video: "拆解视频",
  download_media: "下载素材",
  assemble_video: "组装成片",
  media_edit: "剪辑视频",
  execute_workflow: "编排出片",
  create_skill: "创建技能",
  get_agent: "查看智能体配置",
  update_agent: "修改智能体",
  patch_agent_prompt: "微调提示词",
  exec: "执行技能脚本",
  get_runtime_context: "运行时上下文",
  memory_search: "检索记忆",
  memory_get: "读取记忆",
  memory_write: "写入记忆",
  memory_update_canvas: "更新画布",
  manage_installs: "装卸技能与工具",
  set_skill_tags: "编辑技能标签",
  list_capabilities: "查看可用技能与工具",
  read: "读取文件",
};
const toolLabel = (t: string) => uiText(TOOL_LABEL[t] ?? t);

const SKILL_LABEL: Record<string, string> = {
  "video-generation": "生成视频",
  "trend-product-selection": "热点发现和选品",
  "video-analysis": "视频拆解",
  "decompose-script-to-workflow": "脚本拆工作流",
  "distill-skill": "沉淀技能",
  "skill-creator": "撰写技能",
};

/** 技能名 → 展示名。没登记的（租户自建 custom-xxx）去掉 custom- 前缀直接用 slug */
const skillName = (n: string) => SKILL_LABEL[n] ? uiText(SKILL_LABEL[n]) : n.replace(/^custom-/, "");

/**
 * 工具步骤的标题：read 命中技能/参考时显示"加载技能/读取参考"，搜索类带上搜索词，其余为"调用工具"。
 * 技能目录同时匹配 `<租户>/skills/` 与中心库 `.pi/skillhub/`——多租户改造后技能已从
 * `.pi/skills/` 搬到 `data/tenants/<id>/skills/`，只认老路径的话永远退化成"读取文件"。
 */
const SKILL_MD_RE = /(?:^|\/)(?:skills|skillhub)\/([^/]+)\/SKILL\.md$/;
const SKILL_FILE_RE = /(?:^|\/)(?:skills|skillhub)\/([^/]+)\/(.+)$/;

function toolHeader(p: Extract<MsgPart, { kind: "tool" }>): string {
  if (p.tool === "read" && p.arg) {
    const skill = SKILL_MD_RE.exec(p.arg);
    if (skill) return `${uiText("加载技能 ·")} ${skillName(skill[1])}`;
    const ref = /\.pi\/references\/(?:category\/)?([^/]+)\.md$/.exec(p.arg);
    if (ref) return `${uiText("读取参考 ·")} ${ref[1]}`;
    // 技能里的附属文件（prompt-design.md 等）：标出属于哪个技能，比裸文件名有信息量
    const sub = SKILL_FILE_RE.exec(p.arg);
    if (sub) return `${uiText("技能文件 ·")} ${skillName(sub[1])}/${sub[2]}`;
    return `${uiText("读取文件 ·")} ${p.arg.split("/").pop() ?? p.arg}`;
  }
  // 搜索词直接进标题：一眼看出这一步在搜什么，多轮换词检索时尤其有用
  if (p.arg && (p.tool === "search_products" || p.tool === "web_search")) {
    return `${toolLabel(p.tool)} · ${p.arg}`;
  }
  return `${uiText("调用工具 ·")} ${toolLabel(p.tool)}`;
}

type ToolPart = Extract<MsgPart, { kind: "tool" }>;
type Block = { kind: "toolRun"; items: ToolPart[] } | { kind: "part"; part: MsgPart; index: number };

/** 把连续的 tool part 归成一组（≥2 个才成组，单个仍走原来的 ToolStep） */
function groupParts(parts: MsgPart[]): Block[] {
  const out: Block[] = [];
  let run: { items: ToolPart[]; start: number } | null = null;
  const flush = () => {
    if (!run) return;
    if (run.items.length > 1) out.push({ kind: "toolRun", items: run.items });
    else out.push({ kind: "part", part: run.items[0], index: run.start });
    run = null;
  };
  parts.forEach((p, i) => {
    if (p.kind === "tool") {
      if (run) run.items.push(p);
      else run = { items: [p], start: i };
      return;
    }
    flush();
    out.push({ kind: "part", part: p, index: i });
  });
  flush();
  return out;
}

/**
 * 一组连续工具调用。**一律默认折叠，跑动中也折叠**——过程性内容不该占着屏幕，
 * 想看再点开。
 *
 * 折叠态下仍然给两样东西，否则长任务会像卡死：
 * - 跑动中成员的进度（message/percent）压成一行；
 * - 产物（成片/图/音频）照常直出——它们是交付物，藏起来等于没给。
 */
function ToolGroup({ items }: { items: ToolPart[] }) {
  const [open, setOpen] = useState(false);
  const running = items.some((p) => p.status === "running");
  const failed = items.some((p) => p.status === "error");
  const show = open;
  // 折叠态下的进度：取第一个有话说的在跑成员
  const live = !show ? items.find((p) => p.status === "running" && (p.message || p.percent != null)) : undefined;

  // 摘要：按工具名计数，如「商品搜索 ×7、读取文件 ×1」
  const counts = new Map<string, number>();
  for (const p of items) counts.set(toolLabel(p.tool), (counts.get(toolLabel(p.tool)) ?? 0) + 1);
  const summary = [...counts].map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join(uiText("、"));

  // 组耗时取**墙钟**（首尾区间）而非各调用之和——并行时两者差好几倍
  const spans = items.filter((p) => p.ms != null && p.atMs != null);
  const wall = spans.length
    ? Math.max(...spans.map((p) => p.atMs!)) - Math.min(...spans.map((p) => p.atMs! - p.ms!))
    : undefined;
  const dur = fmtMs(wall);

  const outputs = show
    ? null
    : items.filter((p) => p.video || p.images?.length || p.audios?.length || p.error);

  return (
    <div className="tool-group">
      <button className="thinking-toggle tool-toggle" onClick={() => setOpen((v) => !v)}>
        <span>
          {show ? "▾" : "▸"} {items.length} {uiText("个工具 ·")} {summary}
        </span>
        {running ? (
          <span className="ts-badge running">
            <span className="spinner" /> {uiText("进行中")}</span>
        ) : failed ? (
          <span className="ts-badge err">{uiText("✗ 有失败")}{dur ? ` · ${dur}` : ""}</span>
        ) : (
          <span className="ts-badge done">{uiText("✓ 完成")}{dur ? ` · ${dur}` : ""}</span>
        )}
      </button>

      {/* 折叠时也要看得见在跑什么，否则长任务像卡死 */}
      {live ? (
        <div className="tool-step-live">
          {live.message ? <div className="tool-step-msg">{live.message}</div> : null}
          {typeof live.percent === "number" ? (
            <div className="progress">
              <div className="progress-bar" style={{ width: `${Math.max(2, Math.min(100, live.percent))}%` }} />
            </div>
          ) : null}
        </div>
      ) : null}

      {show ? (
        <div className="tool-group-body">
          {items.map((p) => (
            <ToolStep key={p.id} p={p} />
          ))}
        </div>
      ) : outputs?.length ? (
        <div className="tool-step-output">
          {outputs.map((p) => (
            <div key={p.id}>
              {p.video ? <VideoCard video={p.video} /> : null}
              {p.images?.map((src) => <ImageCard key={src} src={src} />)}
              {p.audios?.map((src) => <AudioCard key={src} src={src} />)}
              {p.error ? <div className="error-card">⚠ {p.error}</div> : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ToolStep({ p }: { p: Extract<MsgPart, { kind: "tool" }> }) {
  // 一律默认折叠，跑动中也折叠——过程性内容不占屏幕，想看再点开。
  // 进度条与产物都在折叠体之外单独渲染，收起时照样看得见，不会显得卡死。
  const [open, setOpen] = useState(false);
  const badge =
    p.status === "running" ? (
      <span className="ts-badge running">
        <span className="spinner" /> {uiText("进行中")}</span>
    ) : p.status === "error" ? (
      <span className="ts-badge err">{uiText("✗ 失败")}{fmtMs(p.ms) ? ` · ${fmtMs(p.ms)}` : ""}</span>
    ) : (
      <span className="ts-badge done">{uiText("✓ 完成")}{fmtMs(p.ms) ? ` · ${fmtMs(p.ms)}` : ""}</span>
    );
  return (
    <div className="tool-step">
      <button className="thinking-toggle tool-toggle" onClick={() => setOpen((v) => !v)}>
        <span>
          {open ? "▾" : "▸"} {toolHeader(p)}
        </span>
        {badge}
      </button>
      {/* 生成进度：跑的时候要看得见，不用展开 */}
      {p.status === "running" && (p.message || typeof p.percent === "number") ? (
        <div className="tool-step-live">
          {p.message ? <div className="tool-step-msg">{p.message}</div> : null}
          {typeof p.percent === "number" ? (
            <div className="progress">
              <div className="progress-bar" style={{ width: `${Math.max(2, Math.min(100, p.percent))}%` }} />
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 过程细节（prompt / 工作流 / 商品明细 / 工具返回）默认折叠——它们是排查用的。
          商品卡放在这里而不是下面的产物区：搜索结果是"过程料"，不是这一步的交付物。 */}
      {open ? (
        <div className="tool-step-body">
          {/* 入参排在最前：看工具这一步的顺序就是「传了什么 → 拿回什么」。
              自身也默认折叠，展开气泡不会立刻糊一屏 JSON。 */}
          {p.args ? <Collapsible label={uiText("调用入参")} text={p.args} /> : null}
          {p.script ? <ScriptCard prompt={p.script} /> : null}
          {p.workflow?.nodes?.length ? <WorkflowProgress nodes={p.workflow.nodes} /> : null}
          {p.productIds?.length ? <ToolProducts ids={p.productIds} /> : null}
          {p.resultText ? <Collapsible label={uiText("工具返回")} text={p.resultText} /> : null}
        </div>
      ) : null}

      {/* 产物永远直接显示：成片/图/音频是这一步的交付物，藏在折叠里等于没给 */}
      {p.video || p.images?.length || p.audios?.length || p.error ? (
        <div className="tool-step-output">
          {p.video ? <VideoCard video={p.video} /> : null}
          {p.images?.map((src) => <ImageCard key={src} src={src} />)}
          {p.audios?.map((src) => <AudioCard key={src} src={src} />)}
          {p.error ? <div className="error-card">⚠ {p.error}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

function ScriptCard({ prompt }: { prompt: string }) {
  return (
    <div className="script-card">
      <div className="script-head">{uiText("🎬 最终生成脚本")}</div>
      <pre className="script-body">{prompt}</pre>
    </div>
  );
}

const WF_NODE_LABEL: Record<string, string> = {
  gen_image: "生图",
  tts: "口播",
  gen_video: "生视频",
  concat: "拼接",
  assemble: "组装",
};
const WF_STATUS_ICON: Record<WorkflowNodeState["status"], string> = {
  pending: "○",
  running: "◐",
  done: "●",
  failed: "✗",
};

function WfThumb({ n }: { n: WorkflowNodeState }) {
  if (!n.outputUrl) return null;
  if (n.outputKind === "image") return <img className="wf-thumb" src={n.outputUrl} alt={n.id} />;
  if (n.outputKind === "video")
    // #t=0.1 让未播放前也显示首帧
    return <video className="wf-thumb" src={`${n.outputUrl}#t=0.1`} muted playsInline preload="metadata" />;
  if (n.outputKind === "audio") return <span className="wf-thumb wf-thumb-audio">♪</span>;
  return null;
}

// 入参字段中文标签；prompt/text 作为大文本块突出显示
const WF_INPUT_LABEL: Record<string, string> = {
  prompt: "Prompt",
  text: "口播文案",
  reference: "参考图",
  first_frame: "首帧图",
  audio: "驱动音频",
  duration_from: "时长取自",
  duration: "时长(秒)",
  generate_audio: "自带音频",
  ratio: "画幅",
  seed: "种子",
  gender: "音色性别",
  voice_id: "音色id",
  videos: "拼接片段",
  shots: "分镜",
  bgm: "BGM",
  bgm_volume: "BGM音量",
};
const WF_INPUT_BIG = new Set(["prompt", "text"]);

// 会渲染成实际媒体的引用字段（单个引用）；videos/shots 是引用数组，单独处理
const WF_REF_KEYS = new Set(["reference", "first_frame", "audio", "bgm"]);
const VID_EXT = /\.(mp4|webm|mov)(\?|#|$)/i;
const AUD_EXT = /\.(wav|mp3|m4a|aac|ogg)(\?|#|$)/i;

/** 把一个引用（$node / @product / /media / https）解析成可渲染的 {url,kind}，或回退为原文 */
function resolveRef(ref: string, byId: Map<string, WorkflowNodeState>): { url?: string; kind?: string; label: string } {
  if (ref.startsWith("$")) {
    const n = byId.get(ref.slice(1));
    if (n?.outputUrl) return { url: n.outputUrl, kind: n.outputKind, label: ref }; // 已产出→渲染实际产物
    return { label: `${ref}${uiText("（生成中/未产出）")}` };
  }
  if (ref === "@product") return { label: uiText("会话商品图") };
  if (/^https?:\/\//i.test(ref) || ref.startsWith("/media") || ref.startsWith("data:")) {
    const kind = VID_EXT.test(ref) ? "video" : AUD_EXT.test(ref) ? "audio" : "image";
    return { url: ref.startsWith("data:") ? ref : withBase(ref), kind, label: ref };
  }
  return { label: ref };
}

/** 渲染一个已解析的引用：实际图/视频/音频，取不到则显示原文 */
function WfRefMedia({ refStr, byId }: { refStr: string; byId: Map<string, WorkflowNodeState> }) {
  const r = resolveRef(refStr, byId);
  if (r.url && r.kind === "image") return <img className="wf-d-refmedia" src={r.url} alt={refStr} title={refStr} />;
  if (r.url && r.kind === "video")
    return <video className="wf-d-refmedia" src={`${r.url}#t=0.1`} muted playsInline preload="metadata" controls title={refStr} />;
  if (r.url && r.kind === "audio") return <audio className="wf-d-refaudio" src={r.url} controls />;
  return <span className="wf-d-val wf-d-reftext">{r.label}</span>;
}

/** 节点入参预览：prompt/text 大块；引用字段渲染成实际媒体；其余 key:value 逐行 */
function WfInput({ input, byId }: { input?: Record<string, unknown>; byId: Map<string, WorkflowNodeState> }) {
  const entries = Object.entries(input ?? {}).filter(([, v]) => v != null && v !== "");
  if (!entries.length) return <div className="wf-d-empty">{uiText("（无输入参数）")}</div>;
  return (
    <div className="wf-d-input">
      {entries.map(([k, v]) => {
        const label = uiText(WF_INPUT_LABEL[k] ?? k);
        if (WF_INPUT_BIG.has(k))
          return (
            <div key={k} className="wf-d-field wf-d-bigfield">
              <div className="wf-d-key">{label}</div>
              <pre className="wf-d-prompt">{String(v)}</pre>
            </div>
          );
        // 单个媒体引用 → 渲染实际
        if (WF_REF_KEYS.has(k) && typeof v === "string")
          return (
            <div key={k} className="wf-d-field wf-d-reffield">
              <div className="wf-d-key">{label}</div>
              <WfRefMedia refStr={v} byId={byId} />
            </div>
          );
        // concat 的多段视频引用
        if (k === "videos" && Array.isArray(v))
          return (
            <div key={k} className="wf-d-field wf-d-reffield">
              <div className="wf-d-key">{label}（{v.length}）</div>
              <div className="wf-d-refrow">{v.map((r, i) => <WfRefMedia key={i} refStr={String(r)} byId={byId} />)}</div>
            </div>
          );
        // assemble 的逐拍 {video, voice?}
        if (k === "shots" && Array.isArray(v))
          return (
            <div key={k} className="wf-d-field wf-d-reffield">
              <div className="wf-d-key">{label}（{v.length}）</div>
              <div className="wf-d-refrow">
                {v.map((s, i) => (
                  <div key={i} className="wf-d-shot">
                    {s?.video ? <WfRefMedia refStr={String(s.video)} byId={byId} /> : null}
                    {s?.voice ? <WfRefMedia refStr={String(s.voice)} byId={byId} /> : null}
                  </div>
                ))}
              </div>
            </div>
          );
        const val = typeof v === "string" ? v : JSON.stringify(v);
        return (
          <div key={k} className="wf-d-field">
            <span className="wf-d-key">{label}</span>
            <span className="wf-d-val">{val}</span>
          </div>
        );
      })}
    </div>
  );
}

/** 节点详情浮层：左「输入(prompt/引用→实际媒体)」+ 右「输出(放大预览)」 */
function WfNodeDetail({ node, nodes, onClose }: { node: WorkflowNodeState; nodes: WorkflowNodeState[]; onClose: () => void }) {
  const out = node.outputUrl;
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  return (
    <div className="wf-detail-overlay" onClick={onClose}>
      <div className="wf-detail" onClick={(e) => e.stopPropagation()}>
        <div className="wf-detail-head">
          <span className={`wf-dot ${node.status}`}>{WF_STATUS_ICON[node.status]}</span>
          <span className="wf-detail-title">{uiText(WF_NODE_LABEL[node.type] ?? node.type)} · {node.id}</span>
          <button className="wf-toggle" onClick={onClose}>{uiText("关闭")}</button>
        </div>
        <div className="wf-detail-body">
          <div className="wf-detail-col">
            <div className="wf-d-section">{uiText("输入")}</div>
            <WfInput input={node.input} byId={byId} />
          </div>
          <div className="wf-detail-col">
            <div className="wf-d-section">{uiText("输出")}</div>
            {out && node.outputKind === "image" ? (
              <img className="wf-d-media" src={out} alt="" />
            ) : out && node.outputKind === "video" ? (
              <video className="wf-d-media" src={out} controls autoPlay playsInline />
            ) : out && node.outputKind === "audio" ? (
              <audio className="wf-d-audio" src={out} controls autoPlay />
            ) : (
              <div className="wf-d-empty">
                {node.status === "failed" ? uiText("（失败）") : node.status === "done" ? uiText("（无产出）") : uiText("生成中…")}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * execute_workflow 的节点可视化。默认「图」(B 档：按依赖分层的 DAG)，可切「清单」(A 档：逐行 + 缩略图)。
 * 两种视图共用同一份带 deps 的节点状态流。点任一节点看它的输入(prompt/引用)与输出。
 */
function WorkflowProgress({ nodes }: { nodes: WorkflowNodeState[] }) {
  const [view, setView] = useState<"graph" | "list">("graph");
  const [detail, setDetail] = useState<WorkflowNodeState | null>(null);
  const doneCount = nodes.filter((n) => n.status === "done").length;
  // detail 只存了点击那刻的快照；用最新 nodes 里的同 id 覆盖，保证运行中产物/状态实时更新
  const liveDetail = detail ? nodes.find((n) => n.id === detail.id) ?? detail : null;
  return (
    <div className="wf-progress">
      <div className="wf-head">
        <span>{uiText("编排进度 ·")} {doneCount}/{nodes.length} {uiText("节点")}</span>
        <button className="wf-toggle" onClick={() => setView((v) => (v === "graph" ? "list" : "graph"))}>
          {view === "graph" ? uiText("☰ 清单") : uiText("⛓ 图")}
        </button>
      </div>
      {view === "graph" ? (
        <WorkflowGraph nodes={nodes} onOpen={setDetail} />
      ) : (
        <WorkflowList nodes={nodes} onOpen={setDetail} />
      )}
      {liveDetail ? <WfNodeDetail node={liveDetail} nodes={nodes} onClose={() => setDetail(null)} /> : null}
    </div>
  );
}

/** A 档：逐节点清单 + 缩略图；点整行看输入/输出 */
function WorkflowList({ nodes, onOpen }: { nodes: WorkflowNodeState[]; onOpen: (n: WorkflowNodeState) => void }) {
  return (
    <ol className="wf-nodes">
      {nodes.map((n) => (
        <li key={n.id} className={`wf-node ${n.status}`} onClick={() => onOpen(n)} title={uiText("点击看输入/输出")}>
          <span className={`wf-dot ${n.status}`}>{WF_STATUS_ICON[n.status]}</span>
          <span className="wf-type">{uiText(WF_NODE_LABEL[n.type] ?? n.type)}</span>
          <span className="wf-id">{n.id}</span>
          {n.status === "failed" && n.message ? <span className="wf-msg err">{n.message}</span> : null}
          <WfThumb n={n} />
        </li>
      ))}
    </ol>
  );
}

// 依赖图布局常量
const WF_COL = 128; // 层间距（列）
const WF_ROW = 72; // 同层节点行距
const WF_PAD = 10;
const WF_BOX_W = 104;
const WF_BOX_H = 56;

/** B 档：按依赖分层的 DAG（手写 SVG，零依赖）。层 = 从根起的最长路径；同层纵向堆叠，逐层向右。 */
function WorkflowGraph({ nodes, onOpen }: { nodes: WorkflowNodeState[]; onOpen: (n: WorkflowNodeState) => void }) {
  const layout = useMemo(() => {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const level = new Map<string, number>();
    const lvl = (id: string, seen: Set<string> = new Set()): number => {
      if (level.has(id)) return level.get(id) as number;
      if (seen.has(id)) return 0; // 防御性：正常已通过后端无环校验
      seen.add(id);
      const n = byId.get(id);
      const l = !n || n.deps.length === 0 ? 0 : Math.max(...n.deps.map((d) => lvl(d, seen))) + 1;
      level.set(id, l);
      return l;
    };
    nodes.forEach((n) => lvl(n.id));

    const rowByLevel = new Map<number, number>();
    const pos = new Map<string, { x: number; y: number }>();
    for (const n of nodes) {
      const l = level.get(n.id) ?? 0;
      const row = rowByLevel.get(l) ?? 0;
      rowByLevel.set(l, row + 1);
      pos.set(n.id, { x: l * WF_COL + WF_PAD, y: row * WF_ROW + WF_PAD });
    }
    const maxLevel = Math.max(0, ...nodes.map((n) => level.get(n.id) ?? 0));
    const maxRows = Math.max(1, ...[...rowByLevel.values()]);
    const width = maxLevel * WF_COL + WF_BOX_W + WF_PAD * 2;
    const height = maxRows * WF_ROW + WF_PAD * 2;

    const edges: { d: string }[] = [];
    for (const n of nodes) {
      const to = pos.get(n.id);
      if (!to) continue;
      for (const dep of n.deps) {
        const from = pos.get(dep);
        if (!from) continue;
        const x0 = from.x + WF_BOX_W;
        const y0 = from.y + WF_BOX_H / 2;
        const x1 = to.x;
        const y1 = to.y + WF_BOX_H / 2;
        edges.push({ d: `M${x0},${y0} C${x0 + 44},${y0} ${x1 - 44},${y1} ${x1},${y1}` });
      }
    }
    return { pos, width, height, edges };
  }, [nodes]);

  return (
    <div className="wf-graph-scroll">
      <div className="wf-graph" style={{ width: layout.width, height: layout.height }}>
        <svg className="wf-edges" width={layout.width} height={layout.height}>
          {layout.edges.map((e, i) => (
            <path key={i} d={e.d} fill="none" />
          ))}
        </svg>
        {nodes.map((n) => {
          const p = layout.pos.get(n.id);
          if (!p) return null;
          return (
            <div
              key={n.id}
              className={`wf-gnode ${n.status}`}
              style={{ left: p.x, top: p.y, width: WF_BOX_W, height: WF_BOX_H }}
              onClick={() => onOpen(n)}
              title={uiText("点击看输入/输出")}
            >
              <div className="wf-gnode-head">
                <span className={`wf-dot ${n.status}`}>{WF_STATUS_ICON[n.status]}</span>
                <span className="wf-type">{uiText(WF_NODE_LABEL[n.type] ?? n.type)}</span>
              </div>
              <div className="wf-gnode-id">{n.id}</div>
              <WfThumb n={n} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** 从 /media/xxx.mp4 取文件名，用于展示与下载命名 */
function fileNameOf(url: string): string {
  try {
    return decodeURIComponent(url.split("?")[0].split("/").pop() || url);
  } catch {
    return url;
  }
}

/** 产物落盘位置：媒体都在当前租户的 media 目录下，告诉用户去哪找 */
const MEDIA_HINT = "可在当前工作区的 Workspace 面板查看素材。";

function VideoCard({ video }: { video: VideoResult }) {
  const name = fileNameOf(video.localUrl);
  return (
    <div className="video-card">
      <video controls src={video.localUrl} playsInline preload="metadata" title={`${name}\n${uiText(MEDIA_HINT)}`} />
      <div className="video-actions">
        <a href={video.localUrl} download={name} className="btn-link">{uiText("下载视频")}</a>
        <a href={video.localUrl} target="_blank" rel="noreferrer" className="btn-link">{uiText("新窗口打开")}</a>
      </div>
    </div>
  );
}

function ImageCard({ src }: { src: string }) {
  const name = fileNameOf(src);
  return (
    <div className="image-card">
      <img src={src} alt={name} title={`${name}\n${uiText(MEDIA_HINT)}`} />
      <div className="video-actions">
        <a href={src} download={name} className="btn-link">{uiText("下载图片")}</a>
        <a href={src} target="_blank" rel="noreferrer" className="btn-link">{uiText("新窗口打开")}</a>
      </div>
    </div>
  );
}

function AudioCard({ src }: { src: string }) {
  return (
    <div className="audio-card">
      <audio controls src={src} />
      <a href={src} download className="btn-link">{uiText("下载音频")}</a>
    </div>
  );
}
