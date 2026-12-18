import { t as uiText } from "./locale";
/**
 * 助手文本里的 GUI 指令解析：::product / ::compare / ::ask。
 *
 * 载荷是 JSON 对象，且 ::compare 里含嵌套对象（rows:[{k,v}]），所以**不能**用
 * `\{[^{}]*\}` 这种正则截取——改成从 `{` 起做花括号配对扫描（跳过字符串内的花括号）。
 * 纯函数放这里（不依赖 React），渲染在 Message.tsx；单独成文件是为了能直接跑测试。
 */
export type CardData = {
  id: string;
  pitch?: string;
  tags?: string[];
  /**
   * `"h"` = 横排卡片。新 GUI 协议专用：那边的 shortTitle/reason 是**卡片上方的独立文案**，
   * 不进卡片内部，卡片只剩图+标题+价格，竖排网格里会显得空且窄，所以改成一行一张的横排。
   */
  layout?: "h";
  /**
   * 原始 GUI 协议卡型（`table_card` / `product_list_card` …）。**只给前端角标用**，
   * 渲染分支一律不看它——同一种老指令下挂着多个模型侧卡型（table_card 和
   * product_compare_card 都渲染成对比表），要是让渲染去分叉，这层收敛就白做了。
   */
  t?: string;
  /**
   * 这张卡来自本条消息里的第几个 `<<<JSON>>>` 块。**只用来切分组**：
   * 一张 `product_list_card` 会摊成 N 条 `::product` 指令，渲染层靠「连续」把它们
   * 拼回一排——但两张卡挨着出（list 后面紧跟 single、中间没正文）时，
   * 光看连续性会把它们并成一组，边框和角标就都标错了。块序号让边界永远可判。
   */
  b?: number;
};
export type CmpRow = { k: string; v: string[] };
export type CmpData = { ids: string[]; rows?: CmpRow[]; pick?: string; t?: string };
export type AskData = { q: string; options: string[]; t?: string };
/** 选择器卡：让用户去挑商品/店铺，**载荷本来就是空的**，靠 kind 决定提示文案 */
export type SelectData = { kind: string; hint: string };
/** 「查看更多」的两层 tab：外层入口名 + 若干方向分组，每组一串 itemId */
export type MoreData = { title: string; groups: { tag: string; ids: string[] }[]; t?: string };
export type DirectiveName = "product" | "compare" | "ask" | "more" | "select";
export type Token =
  | { kind: "text"; text: string }
  | { kind: "product"; data: CardData }
  | { kind: "compare"; data: CmpData }
  | { kind: "ask"; data: AskData }
  | { kind: "more"; data: MoreData }
  | { kind: "select"; data: SelectData }
  /**
   * 流式中途：指令已经开了头但载荷还没吐完。渲染成占位骨架，
   * 而不是把 `::product{"id":"12` 这种半截 JSON 当文本刷在屏幕上。
   * `raw` 是原始片段——流结束时若仍未闭合（模型被截断），退回原样显示，不静默吞内容。
   */
  | { kind: "pending"; name: DirectiveName; raw: string };

const NAMES: DirectiveName[] = ["product", "compare", "ask", "more", "select"];
const DIRECTIVE_RE = /::(product|compare|ask|more|select)\{/g;
/** 结尾处「刚吐了一半的指令名」，如 `::pro`、`::compa`。命中就先藏起来，免得字符乱跳 */
const PARTIAL_HEAD_RE = new RegExp(
  `::(?:${NAMES.flatMap((n) => Array.from({ length: n.length }, (_, i) => n.slice(0, i + 1))).join("|")})?$`,
);

/**
 * 新 GUI 协议（`<<<JSON …presentationOutput… JSON>>>`）→ 旧 `::` 指令。
 *
 * 放在 parseDirectives 入口做一次文本改写，渲染层（Message.tsx / ProductCard / AskChips）
 * 完全不用改。文本里没有 `<<<JSON` 就原样返回，对旧协议零开销。
 *
 * 字段映射：
 *   product_multi_vertical_style_v1 → ::product{id, layout:"h"}
 *     id ← data.itemIds[0]（新协议这里是**单元素数组**，外层卡就渲染这一个商品）
 *     `**shortTitle**` 与 `reason` **原样留在正文里**，由 markdown 渲染成卡片的前置文案，
 *     不塞进卡片内部：它们说的是「这一组是什么、为什么推荐」，和卡片自带的标题/价格
 *     挤在一起既重复又拥挤。卡片因此只剩图+标题+价格，竖排网格里太空，故标 layout:"h" 横排。
 *   button_horizontal → ::ask
 *     q       ← 按钮组上方那行 **加粗问句**（这行**要吃掉**，它会变成 ask 组件自己的问句）
 *     options ← data.buttons
 *
 * **两套协议互不影响**：`layout` 只有本函数会写，手写的 `::product{...}` 不带它，
 * 仍按原来的竖排网格 + pitch/tags 渲染。
 *
 * **会丢的东西**：`categoryInfo.categoryList` 的「更多商品」抽屉（每个维度最多 15 个候选）
 * ——旧卡片没有这层浮层，这些 itemId 只能丢掉。要保留得先给 ProductCard 加抽屉。
 *
 * **流式**：块只吐了一半（有 `<<<JSON` 没 `JSON>>>`）时，翻成一个**不闭合**的 `::product{`，
 * 让下游 parseDirectives 走它已有的 pending 分支渲染骨架——而不是把半截 JSON 刷在屏幕上。
 */
/** 兼容开头多一个尖括号的 JSON 卡片标记。 */
/**
 * 选择器类卡片 → 提示文案。这些卡的载荷是空的，作用是把选择权交回给用户。
 * 真实 App 里点开是商品/店铺选择面板；本地前端没有那层，就渲染成一条明确的提示，
 * 让用户知道"轮到我挑了"，而不是什么都看不到。
 */
const SELECTOR_HINT: Record<string, string> = {
  item_selector: "请选择一个商品",
  product_compare_button_vertical: "请选择要对比的商品",
  multi_item_select_card: "请选择要对比的商品",
  shop_card: "请选择店铺",
};

const NEW_BLOCK = /<<<JSON>?\s*([\s\S]*?)\s*JSON>>>/g;
/** 按钮组前面只有一行加粗问句 */
const TITLE_TAIL = /\*\*([^*\n]+)\*\*[ \t]*\r?\n?[ \t]*$/;

export function normalizeGuiProtocol(text: string): string {
  if (!text.includes("<<<JSON")) return text;
  const out: string[] = [];
  let last = 0;
  let blk = 0; // 块序号，给商品卡分组用（见 CardData.b）
  let m: RegExpExecArray | null;
  NEW_BLOCK.lastIndex = 0;
  while ((m = NEW_BLOCK.exec(text))) {
    blk++;
    let before = text.slice(last, m.index);
    let payload: Record<string, unknown> | null = null;
    try {
      payload = JSON.parse(m[1]) as Record<string, unknown>;
    } catch {
      payload = null;
    }
    // 新协议 type 在顶层、字段平铺；老协议裹一层 presentationOutput。两种都认。
    const po = (payload?.presentationOutput ?? payload ?? null) as Record<string, unknown> | null;
    const type = String(po?.type ?? "");
    const data = (po?.data ?? po ?? {}) as Record<string, unknown>;

    // 同时支持旧信封格式和顶层 type。
    if (SELECTOR_HINT[type]) {
      /** 先识别选择面板，再解析带商品内容的卡片。 */
      out.push(before, `::select${JSON.stringify({ kind: type, hint: uiText(SELECTOR_HINT[type]) })}`);
    } else if (type === "product_compare_card") {
      /**
       * **必须排在 `product_` 前缀分支前面**：它也以 product_ 开头，但结构完全不同
       * （用 `id` 不是 `itemId`），落进商品卡分支会取不到任何 id → 整块被静默吞掉，
       * 用户连降级提示都看不到。这个 bug 上线过，别把顺序调回去。
       *
       * 复用已有的 ::compare 组件：id 当商品 id，其余字段每个成一行。
       *
       * **对比维度是动态的**：模型按品类和用户关注点自己定（手机比续航/芯片，面膜比功效/成分），
       * 所以除了 `id` / `sku_id` 这两个结构字段，**剩下的键一律当维度**，不要写死。
       * 这里原来只认「规格」一个键，模型一写别的维度整张表就变空——
       * 而 CompareTable 的 rows 本来就是 `{k, v}` 任意键值，渲染层从来没有这个限制。
       *
       * 维度顺序按**模型给的键序**（首次出现为准）：那是它排的优先级，不该被我们重排。
       */
      const items = Array.isArray(data.items) ? (data.items as Record<string, unknown>[]) : [];
      // itemId 是现行写法（与其余商品卡一致）；`id` 是老写法，留着兼容历史会话与已发出的分享
      const ids = items.map((x) => String(x?.itemId ?? x?.id ?? "")).filter(Boolean);
      out.push(before);
      if (ids.length >= 2) {
        const SKIP = new Set(["itemId", "skuId", "id", "sku_id"]);
        const keys: string[] = [];
        for (const it of items) {
          for (const k of Object.keys(it ?? {})) if (!SKIP.has(k) && !keys.includes(k)) keys.push(k);
        }
        // 某件商品缺这个维度就留空，由 CompareTable 显示「—」，不要整行丢掉
        const rows = keys
          .map((k) => ({ k, v: items.map((it) => (it?.[k] == null ? "" : String(it[k]))) }))
          .filter((r) => r.v.some((x) => x !== ""));
        out.push(`::compare${JSON.stringify({ ids, rows, t: type })}`);
      }
    } else if (type.startsWith("product_")) {
      // 新协议 items[{itemId,reason,tags}]；老协议 itemIds[]（reason/tags 在正文里）
      const items = Array.isArray((data as { items?: unknown }).items)
        ? ((data as { items: Record<string, unknown>[] }).items)
        : [];
      const ids = items.length
        ? items.map((x) => String(x.itemId ?? "")).filter(Boolean)
        : (Array.isArray(data.itemIds) ? data.itemIds : []).map(String).filter(Boolean);
      // 新协议单卡：itemId 在顶层
      if (!ids.length && typeof data.itemId === "string") ids.push(data.itemId);
      /**
       * **不吃掉**卡片上方那两行 `**shortTitle**` / `reason`——原样留在正文里，
       * 由 markdown 渲染成卡片的前置文案。
       *
       * 也**不再**把 reason 塞进 pitch、把 tagName 塞进 tags：新协议里这两样是
       * 「这一组是什么、为什么推荐」的组级说明，塞进卡片内部会和卡片自带的标题/价格
       * 挤在一起重复且拥挤。卡片只留图+标题+价格，靠上方文案说事。
       */
      out.push(before);
      /**
       * **新老协议在这里语义不同**：
       * - 老协议一张卡 = 一个商品（itemIds 是单元素数组，多的在 categoryInfo 抽屉里），
       *   所以只渲染 ids[0]；
       * - 新协议 `product_list_card` 一张卡 = 一排多个商品（items[]），要**全部**渲染。
       * 判据用「原始载荷里有没有 items」而不是「ids 长度 > 1」——老协议偶尔也会给多个 id，
       * 那种情况按老语义仍只出首个。
       */
      const many = items.length > 0;
      /**
       * **新协议下 reason/tags 必须透传**：它们是卡片上唯一的推荐说明。
       * 迁移初期这里只透传 id，因为老协议把「这一组是什么、为什么推荐」写在卡片
       * **上方的正文**里，卡内再放一遍就是重复。但新协议把说明挪进了 `items[]`，
       * 正文那两行已经不写了——继续丢弃就等于让模型精心蒸馏的 30 字推荐理由
       * 一个字都到不了屏幕上，用户只看到一排光秃秃的图+标题+价格。
       *
       * 老协议路径（没有 items、也没有顶层 itemId）依旧不带 pitch/tags，
       * 它的文案还在正文里。
       */
      const pick = (o: Record<string, unknown>) => {
        const pitch = typeof o.reason === "string" && o.reason.trim() ? o.reason.trim() : undefined;
        const tags = (Array.isArray(o.tags) ? o.tags : [])
          .filter((x): x is string => typeof x === "string" && x.trim() !== "")
          .map((x) => x.trim());
        return { ...(pitch ? { pitch } : {}), ...(tags.length ? { tags } : {}) };
      };
      const single = !many && typeof data.itemId === "string";
      /** 保留未识别卡片，以便前端显示回退内容。 */
      if (!ids.length) {
        out.push(`\n\n*[${type} ${uiText("卡片暂不支持渲染]*")}\n\n`);
        continue;
      }
      for (const [i, id] of (many ? ids : ids.slice(0, 1)).entries()) {
        const extra = many ? pick(items[i] ?? {}) : single ? pick(data) : {};
        out.push(`::product${JSON.stringify({ id, ...(many ? {} : { layout: "h" as const }), ...extra, t: type, b: blk })}`);
      }
    } else if (type === "table_card") {
      /** 表格以商品为列、比较维度为行。 */
      const rows = Array.isArray(data.rows) ? (data.rows as Record<string, unknown>[]) : [];
      const ids: string[] = [];
      for (const r of rows) {
        for (const c of (Array.isArray(r?.cells) ? r.cells : []) as Record<string, unknown>[]) {
          const id = String(c?.columnId ?? "");
          if (id && !ids.includes(id)) ids.push(id);
        }
      }
      out.push(before);
      if (ids.length >= 2) {
        const cmpRows = rows
          .map((r) => {
            const byId = new Map<string, string>();
            for (const c of (Array.isArray(r?.cells) ? r.cells : []) as Record<string, unknown>[]) {
              const id = String(c?.columnId ?? "");
              if (id) byId.set(id, String(c?.text ?? "").trim());
            }
            return { k: String(r?.label ?? r?.id ?? ""), v: ids.map((id) => byId.get(id) ?? "") };
          })
          .filter((r) => r.k && r.v.some((x) => x !== ""));
        if (cmpRows.length) out.push(`::compare${JSON.stringify({ ids, rows: cmpRows, t: type })}`);
      }
    } else if (type === "view_more_card" || type === "view_full_card") {
      /**
       * 两层 tab：`title` 是外层入口名，`categoryList[].tagName` 是里层页签。
       * 商品明细同样按 itemId 查 productStore——和商品卡走同一份数据，不用另外拉。
       *
       * ⚠️ **两个 type 都要认**：现行是 `view_more_card`；`view_full_card` 是中途改过一版
       * 又改回来的名字，那期间产出的会话与分享里是它。只认一个会让另一批页面的这张卡
       * 整块消失（落进下面"认不出的 type"分支，只剩一行灰字）。留着不费什么事。
       */
      const cats = Array.isArray(data.categoryList) ? (data.categoryList as Record<string, unknown>[]) : [];
      const groups = cats
        .map((c) => ({
          tag: typeof c?.tagName === "string" ? c.tagName : "",
          ids: (Array.isArray(c?.itemIds) ? c.itemIds : []).map(String).filter(Boolean),
        }))
        .filter((g) => g.ids.length > 0);
      out.push(before);
      if (groups.length) {
        const title = typeof data.title === "string" && data.title ? data.title : uiText("更多商品");
        out.push(`::more${JSON.stringify({ title, groups, t: type })}`);
      }
    } else if (type === "ask_card") {
      /**
       * `ask_card` 自带 `q`，不用再去上一行猜问句——这正是它比 `button_horizontal`
       * 好的地方：后者把问句留在正文加粗行里，前端只能用 TITLE_TAIL 正则倒着抓，
       * 模型换个写法（问句不加粗、问句后面跟了别的字）就抓空，卡片只剩光秃秃的按钮。
       */
      const opts = (Array.isArray(data.options) ? data.options : [])
        .filter((x): x is string => typeof x === "string" && x.trim() !== "");
      out.push(before);
      if (opts.length) {
        // q 为空就留空——渲染层会只显示按钮、不显示问句行。
        // 原来兜底成「接下来怎么挑？」，模型不写 q 时每张卡都顶着这句死板的话。
        const q = typeof data.q === "string" ? data.q.trim() : "";
        out.push(`::ask${JSON.stringify({ q, options: opts, t: type })}`);
      }
    } else if (type === "button_horizontal") {
      // 老协议，仍有技能在用（77lover）。问句只能从正文倒着抓，见上面的注释。
      const opts = (Array.isArray(data.buttons) ? data.buttons : []).filter(
        (x): x is string => typeof x === "string",
      );
      const t = TITLE_TAIL.exec(before);
      let q = "";
      if (t) {
        q = t[1].trim();
        before = before.slice(0, t.index);
      }
      out.push(before);
      /** 没有标题时也为追问按钮补上问题。 */
      if (opts.length) out.push(`::ask${JSON.stringify({ q: q || uiText("接下来怎么挑？"), options: opts, t: type })}`);
    } else if (type) {
      /**
       * 认不出的 type（order_card / item_select_card / view_more_card 等）：
       * **不要把裸 JSON 吐给用户**——那是一坨没人看得懂的东西。降级成一句提示，
       * 原始内容留在 title 里便于排查。等前端实现了对应组件再从这里摘走。
       */
      out.push(before, `\n\n*[${type} ${uiText("卡片暂不支持渲染]*")}\n\n`);
    } else {
      // 连 type 都没有：可能是流式截断或坏 JSON，原样保留，不静默吞内容
      out.push(before, text.slice(m.index, m.index + m[0].length));
    }
    last = m.index + m[0].length;
  }
  let tail = text.slice(last);
  // 流式中途：块开了头还没收尾。翻成不闭合的 ::product{ 交给下游 pending 分支
  const open = tail.indexOf("<<<JSON");
  if (open >= 0) tail = `${tail.slice(0, open)}::product{`;
  out.push(tail);
  return out.join("");
}

/** 从 s[open]==='{' 开始找配对的 '}'，返回其下标；找不到返回 -1 */
export function matchBrace(s: string, open: number): number {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

const strArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** 把一条指令的 JSON 载荷转成 token；形状不对返回 null（调用方原样显示文本） */
/** 载荷里的原始卡型；缺了就不带这个键，免得 `t: undefined` 混进快照对比 */
const tOf = (d: Record<string, unknown>) => (typeof d.t === "string" && d.t ? { t: d.t } : {});

function toToken(name: string, raw: string): Token | null {
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (name === "product") {
    if (d.id == null) return null;
    return {
      kind: "product",
      data: {
        id: String(d.id),
        pitch: typeof d.pitch === "string" ? d.pitch : undefined,
        tags: strArr(d.tags),
        // layout 只由 normalizeGuiProtocol 写入；手写的 ::product 不带它 → 仍走原来的竖排样式
        ...(d.layout === "h" ? { layout: "h" as const } : {}),
        ...tOf(d),
        ...(typeof d.b === "number" ? { b: d.b } : {}),
      },
    };
  }
  if (name === "compare") {
    const ids = (Array.isArray(d.ids) ? d.ids : []).map(String).filter(Boolean);
    if (ids.length < 2) return null; // 少于两个没什么可比的，退回文本
    const rows = (Array.isArray(d.rows) ? d.rows : [])
      .map((r) => r as Record<string, unknown>)
      .filter((r) => r && typeof r.k === "string")
      .map((r) => ({ k: String(r.k), v: strArr(r.v) }));
    return { kind: "compare", data: { ids, rows, pick: d.pick != null ? String(d.pick) : undefined, ...tOf(d) } };
  }
  if (name === "more") {
    const groups = (Array.isArray(d.groups) ? d.groups : [])
      .map((g) => g as Record<string, unknown>)
      .map((g) => ({ tag: typeof g?.tag === "string" ? g.tag : "", ids: strArr(g?.ids) }))
      .filter((g) => g.ids.length > 0);
    if (!groups.length) return null; // 一个商品都没有的「查看更多」没意义，退回文本
    return { kind: "more", data: { title: typeof d.title === "string" && d.title ? d.title : uiText("更多商品"), groups, ...tOf(d) } };
  }
  if (name === "select") {
    // 选择器卡：kind 决定提示文案，没有其他字段。缺 kind 才退回文本。
    if (typeof d.kind !== "string" || !d.kind) return null;
    return {
      kind: "select",
      data: { kind: d.kind, hint: typeof d.hint === "string" && d.hint ? d.hint : uiText("请在下方选择") },
    };
  }
  const options = strArr(d.options);
  if (typeof d.q !== "string" || !options.length) return null;
  return { kind: "ask", data: { q: d.q, options, ...tOf(d) } };
}

/**
 * 把助手文本切成 文本/指令 token 序列。
 *
 * 花括号没闭合 = 流式还没吐完 → 产出 `pending` 占位 token（而不是把半截 JSON 当文本显示）。
 * 结尾若只吐了半个指令名（`::pro`），同样吞掉，避免字符一个个往外蹦。
 */
export function parseDirectives(input: string): Token[] {
  // 先把新协议的 <<<JSON …>>> 翻成 :: 指令；旧协议文本原样穿过，零开销
  const text = normalizeGuiProtocol(input);
  const tokens: Token[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  DIRECTIVE_RE.lastIndex = 0;
  while ((m = DIRECTIVE_RE.exec(text))) {
    const open = m.index + m[0].length - 1; // 指向 '{'
    const close = matchBrace(text, open);
    if (m.index > last) tokens.push({ kind: "text", text: text.slice(last, m.index) });
    if (close < 0) {
      // 载荷还没闭合：后面全是这条指令的一部分，占位收尾
      tokens.push({ kind: "pending", name: m[1] as DirectiveName, raw: text.slice(m.index) });
      return tokens;
    }
    const tok = toToken(m[1], text.slice(open, close + 1));
    tokens.push(tok ?? { kind: "text", text: text.slice(m.index, close + 1) }); // 解析失败：原样显示
    last = close + 1;
    DIRECTIVE_RE.lastIndex = last;
  }
  if (last < text.length) {
    const tail = text.slice(last);
    // 只吐了 `::com` 这种半个指令名：先藏住，下一帧补齐就成卡片
    const head = tail.match(PARTIAL_HEAD_RE);
    if (head && head.index != null) {
      if (head.index > 0) tokens.push({ kind: "text", text: tail.slice(0, head.index) });
      tokens.push({ kind: "pending", name: "product", raw: tail.slice(head.index) });
    } else {
      tokens.push({ kind: "text", text: tail });
    }
  }
  return tokens;
}
