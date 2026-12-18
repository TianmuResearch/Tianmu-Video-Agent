/**
 * 离线自检 ::product / ::compare / ::ask 的指令解析（不需要浏览器、不花钱）。
 * 用法：npm -w web run test:directives
 */
import { normalizeGuiProtocol, parseDirectives } from "../src/directives.js";

import { setLanguage } from "../src/locale.js";

setLanguage("zh");
let pass = 0;
let fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g === w) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}\n     got  ${g}\n     want ${w}`);
  }
};
const kinds = (t: string) => parseDirectives(t).map((x) => x.kind);

console.log("[1] 基础");
eq("纯文本", kinds("你好呀"), ["text"]);
eq("单个 product", kinds('::product{"id":"1"}'), ["product"]);
eq(
  "连续 product + 前后文本",
  kinds('为你选了：\n::product{"id":"1"}\n::product{"id":"2"}\n还行吗'),
  ["text", "product", "text", "product", "text"],
);

console.log("\n[2] ::compare 的嵌套花括号（老正则接不住的场景）");
const cmp = '::compare{"ids":["a","b"],"pick":"a","rows":[{"k":"续航","v":["12h","8h"]},{"k":"重量","v":["48g","55g"]}]}';
eq("整条被吃掉、不外溢", kinds(`看下对比：${cmp}选 a`), ["text", "compare", "text"]);
const t = parseDirectives(cmp)[0];
eq("字段解析正确", t, {
  kind: "compare",
  data: { ids: ["a", "b"], rows: [{ k: "续航", v: ["12h", "8h"] }, { k: "重量", v: ["48g", "55g"] }], pick: "a" },
});
eq("ids 少于 2 个退回文本", kinds('::compare{"ids":["a"]}'), ["text"]);

console.log("\n[3] ::ask");
eq("正常", kinds('::ask{"q":"什么场景用？","options":["室内","户外"]}'), ["ask"]);
eq("缺 options 退回文本", kinds('::ask{"q":"在哪用？"}'), ["text"]);

console.log("\n[4] 流式半截 / 脏输入");
// 未闭合 = 还在流 → 出 pending 占位（渲染成骨架），而不是把半截 JSON 当文本刷屏。
// 前面已经吐出的正文仍要照常显示，只吞掉指令那一段。
eq("花括号未闭合 → 文本 + 占位", kinds('挑好了：::product{"id":"1","pit'), ["text", "pending"]);
eq("未闭合且前面无正文 → 只有占位", kinds('::compare{"ids":["a"'), ["pending"]);
eq("占位保留原文，供流中断时回退", (() => {
  const t = parseDirectives('::ask{"q":"在哪');
  return t[0].kind === "pending" ? t[0].raw : "";
})(), '::ask{"q":"在哪');
// 只吐了半个指令名，也先藏住，免得字符一个个往外蹦
eq("半个指令名 → 占位", kinds("正文::produ"), ["text", "pending"]);
eq("半个指令名且无正文 → 占位", kinds("::com"), ["pending"]);
eq("普通文本里的 :: 不误吞", kinds("见 std::vector 用法"), ["text"]);
// 正好停在 `::`（可能是 std:: 也可能是指令开头）→ 先当占位藏住；
// raw 原样保留，流结束时 Message 会把它渲染回去，不会永久吞掉
eq("恰好以 :: 结尾 → 占位但不丢内容", (() => {
  const t = parseDirectives("见 std::");
  return [t.map((x) => x.kind), t[1].kind === "pending" ? t[1].raw : ""];
})(), [["text", "pending"], "::"]);
// 闭合了但内容不合法 → 原样文本（模型说了什么就显示什么，不该藏）
eq("JSON 非法 → 原样文本", kinds('::product{id:1}'), ["text"]);
eq("缺 id → 原样文本", kinds('::product{"pitch":"好"}'), ["text"]);

console.log("\n[5] 字符串里的花括号/引号不能骗过扫描器");
eq("pitch 里含 }", kinds('::product{"id":"1","pitch":"含}符号"}后续'), ["product", "text"]);
eq("pitch 里含转义引号", kinds('::product{"id":"1","pitch":"他说\\"好\\""}尾'), ["product", "text"]);

console.log("\n[6] <<<JSON>>> GUI 卡片协议 → ::指令");
const gui = (t: string) => kinds(normalizeGuiProtocol(t));
const J = (o: unknown) => `<<<JSON\n${JSON.stringify(o)}\nJSON>>>`;

// ask_card：q 和 options 都在载荷里，不用去正文猜问句
eq("ask_card 正常", gui(J({ type: "ask_card", q: "主要什么场景用？", options: ["通勤", "露营"] })), ["ask"]);
eq("ask_card 的 q 原样带出", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({ type: "ask_card", q: "预算多少？", options: ["200 内", "200-500"] })));
  return t[0].kind === "ask" ? t[0].data.q : "";
})(), "预算多少？");
// q 缺失不该把整张卡丢掉——按钮才是卡的主体；问句留空，渲染层不显示那一行。
// 原来兜底成「接下来怎么挑？」，模型不写 q 时每张卡都顶着同一句死板的话。
eq("ask_card 缺 q → 问句留空（不兜底）", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({ type: "ask_card", options: ["A", "B"] })));
  return t[0].kind === "ask" ? t[0].data.q : "x";
})(), "");
eq("ask_card 缺 options → 不出卡", gui(J({ type: "ask_card", q: "在哪用？" })), []);
eq("ask_card 空串选项被滤掉", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({ type: "ask_card", q: "?", options: ["A", "", "  "] })));
  return t[0].kind === "ask" ? t[0].data.options : [];
})(), ["A"]);

// 选择器卡：载荷本来就是空的，渲染成"轮到你挑了"的提示，不能静默消失
eq("product_compare_button_vertical → select", gui(J({ type: "product_compare_button_vertical", data: {} })), ["select"]);
eq("item_selector → select", gui(J({ type: "item_selector" })), ["select"]);
eq("shop_card → select", gui(J({ type: "shop_card" })), ["select"]);
eq("选择器提示文案按 kind 给", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({ type: "product_compare_button_vertical", data: {} })));
  return t[0].kind === "select" ? t[0].data.hint : "";
})(), "请选择要对比的商品");
// 其余 product_* 卡型若一个 id 都取不到：仍然降级提示，不静默吞
eq("product_ 取不到 id → 降级提示而非静默吞", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({ type: "product_list_card", items: [] })));
  return t.some((x) => x.kind === "text" && x.text.includes("暂不支持渲染"));
})(), true);

// table_card：行×列，复用 ::compare 渲染
eq("table_card → compare", gui(J({
  type: "table_card",
  rows: [
    { id: "spec", label: "规格", cells: [
      { type: "text", columnId: "111", text: "320g" },
      { type: "text", columnId: "222", text: "160g" },
    ] },
    { id: "price", label: "到手价", cells: [
      { type: "text", columnId: "111", text: "14.9元" },
      { type: "text", columnId: "222", text: "2.9元" },
    ] },
  ],
})), ["compare"]);
eq("table_card 列顺序按首次出现", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({
    type: "table_card",
    rows: [{ id: "a", label: "规格", cells: [
      { columnId: "222", text: "x" }, { columnId: "111", text: "y" },
    ] }],
  })));
  return t[0].kind === "compare" ? t[0].data.ids : [];
})(), ["222", "111"]);
eq("table_card 某行缺某列 → 留空", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({
    type: "table_card",
    rows: [
      { label: "规格", cells: [{ columnId: "111", text: "320g" }, { columnId: "222", text: "160g" }] },
      { label: "产地", cells: [{ columnId: "111", text: "台湾" }] },
    ],
  })));
  return t[0].kind === "compare" ? t[0].data.rows?.[1].v : [];
})(), ["台湾", ""]);
eq("table_card 只有一列 → 不出卡", gui(J({
  type: "table_card", rows: [{ label: "规格", cells: [{ columnId: "111", text: "320g" }] }],
})), []);

// button_horizontal：老协议，问句只能从上一行加粗文字倒着抓
// 加粗那行会被 TITLE_TAIL 吃掉当问句，所以正文没剩下东西，只出 ask
eq("button_horizontal 仍可用", gui(`**往哪个方向再挑挑？**\n${J({ type: "button_horizontal", data: { buttons: ["更便宜", "更轻"] } })}`), ["ask"]);
// 问句没加粗 → TITLE_TAIL 抓不到 → 用兜底句。
// 空着比模板句更糟：光秃秃的按钮，用户不知道在问他什么。真正的解法是让模型写问句
// （已在 system.md 把示例从单星号斜体改成双星号加粗，并写明这是硬要求）。
eq("button_horizontal 问句没加粗 → 用兜底句", (() => {
  const t = parseDirectives(normalizeGuiProtocol(`往哪个方向再挑挑？\n${J({ type: "button_horizontal", data: { buttons: ["更便宜"] } })}`));
  const a = t.find((x) => x.kind === "ask");
  return a && a.kind === "ask" ? a.data.q : "x";
})(), "接下来怎么挑？");

// 商品卡：items[] 全部渲染
eq("product_list_card 多件全出", gui(J({ type: "product_list_card", items: [{ itemId: "1" }, { itemId: "2" }] })), ["product", "product"]);
// reason/tags 是卡片上唯一的推荐说明，丢了用户就只看到光秃秃的图+标题+价格
eq("每件的 reason/tags 按序透传，不串位", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({
    type: "product_list_card",
    items: [
      { itemId: "1", reason: "带储物抽屉", tags: ["98%好评", "顺丰包邮"] },
      { itemId: "2", reason: "科技布免打理", tags: ["单件1.2kg"] },
    ],
  })));
  return t.filter((x) => x.kind === "product").map((x) => (x.kind === "product" ? [x.data.id, x.data.pitch, x.data.tags] : null));
})(), [["1", "带储物抽屉", ["98%好评", "顺丰包邮"]], ["2", "科技布免打理", ["单件1.2kg"]]]);
eq("product_single_card 的顶层 reason 也透传", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({ type: "product_single_card", itemId: "9", reason: "就这款" })));
  return t[0].kind === "product" ? t[0].data.pitch : "";
})(), "就这款");
// 老协议的文案在卡片上方的正文里，卡内不能再来一遍
eq("老协议不带 pitch", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({ presentationOutput: { type: "product_list_card", data: { itemIds: ["5"], reason: "组级说明" } } })));
  return t[0].kind === "product" ? (t[0].data.pitch ?? null) : "?";
})(), null);
// 全是空串的 tags 不该变成一排空标签（parseDirectives 会把缺失补成 []，渲染时按空处理）
eq("全空的 tags 被滤成空", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({ type: "product_list_card", items: [{ itemId: "1", tags: ["", "  "] }] })));
  return t[0].kind === "product" ? t[0].data.tags : "?";
})(), []);
// product_* 是前缀匹配：ranking / single 都当商品卡渲染。
// ranking 因此**丢掉名次语义**，看起来和普通一排商品没区别——要真正体现排名得单独做组件。
eq("product_ranking_card 按商品卡渲染", gui(J({ type: "product_ranking_card", items: [{ itemId: "1" }, { itemId: "2" }] })), ["product", "product"]);
eq("product_single_card 单件", gui(J({ type: "product_single_card", itemId: "9" })), ["product"]);
// 真正没实现的卡型才降级成提示，不吐裸 JSON
eq("order_card 降级成提示", gui(J({ type: "order_card", orderId: "x" })), ["text"]);

console.log("\n[7] view_more_card / product_compare_card");
eq("view_more_card → more", gui(J({ type: "view_more_card", title: "为你推荐", categoryList: [
  { tagName: "带储物", itemIds: ["1", "2"] }, { tagName: "易清洁", itemIds: ["3"] }] })), ["more"]);
eq("分组与 title 原样带出", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({ type: "view_more_card", title: "为你推荐",
    categoryList: [{ tagName: "带储物", itemIds: ["1", "2"] }] })));
  return t[0].kind === "more" ? [t[0].data.title, t[0].data.groups] : null;
})(), ["为你推荐", [{ tag: "带储物", ids: ["1", "2"] }]]);
eq("空分组被滤掉，全空则不出卡", gui(J({ type: "view_more_card", categoryList: [{ tagName: "x", itemIds: [] }] })), []);
eq("缺 title 用兜底名", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({ type: "view_more_card", categoryList: [{ tagName: "a", itemIds: ["1"] }] })));
  return t[0].kind === "more" ? t[0].data.title : "";
})(), "更多商品");

// product_compare_card 也以 product_ 开头但结构不同，分支顺序放错就会落进商品卡分支、
// 取不到 id、整块被静默吞掉（这个 bug 上线过）
eq("product_compare_card → compare（不再被吞）", gui(J({ type: "product_compare_card", items: [
  { itemId: "708812345", skuId: "s1", 续航: "5000mAh" }, { itemId: "708867890", skuId: "s2", 续航: "4400mAh" }] })), ["compare"]);

// 对比维度是**动态的**（手机比续航/芯片，面膜比功效/成分）：除 itemId/skuId 外的键一律当维度。
// 这里原来只认「规格」一个键，模型一写别的维度整张表就变空
eq("任意维度都成行，且按模型给的键序", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({ type: "product_compare_card", items: [
    { itemId: "1", skuId: "a", 续航: "5000mAh", 芯片: "骁龙8" },
    { itemId: "2", skuId: "b", 续航: "4400mAh", 芯片: "天玑9000" }] })));
  return t[0].kind === "compare" ? [t[0].data.ids, t[0].data.rows] : null;
})(), [["1", "2"], [{ k: "续航", v: ["5000mAh", "4400mAh"] }, { k: "芯片", v: ["骁龙8", "天玑9000"] }]]);

eq("某件缺这个维度就留空，不整行丢掉", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({ type: "product_compare_card", items: [
    { itemId: "1", 重量: "199g" }, { itemId: "2" }] })));
  return t[0].kind === "compare" ? t[0].data.rows : null;
})(), [{ k: "重量", v: ["199g", ""] }]);

// 老写法（id / sku_id）留着兼容历史会话与已发出的分享链接
eq("老写法 id/sku_id 仍认", gui(J({ type: "product_compare_card", items: [
  { id: "1", sku_id: "a", 规格: "64G" }, { id: "2", sku_id: "b", 规格: "128G" }] })), ["compare"]);
eq("sku_id 不会被当成对比维度", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({ type: "product_compare_card", items: [
    { id: "1", sku_id: "a", 规格: "64G" }, { id: "2", sku_id: "b", 规格: "128G" }] })));
  return t[0].kind === "compare" ? t[0].data.rows : null;
})(), [{ k: "规格", v: ["64G", "128G"] }]);

eq("只有一件时不出对比表", gui(J({ type: "product_compare_card", items: [{ itemId: "1" }] })), []);
eq("一个维度都没有就不加行", (() => {
  const t = parseDirectives(normalizeGuiProtocol(J({ type: "product_compare_card", items: [{ itemId: "1" }, { itemId: "2" }] })));
  return t[0].kind === "compare" ? t[0].data.rows : null;
})(), []);

console.log("\n[8] 卡型透传（前端角标用）");
// 角标要显示的是**模型侧原始卡型**，不是收敛后的老指令名——两者是多对一：
// table_card 和 product_compare_card 都渲染成 compare，收敛完就分不出来了。
const tOfFirst = (text: string) => {
  const tok = parseDirectives(normalizeGuiProtocol(text))[0];
  return tok && "data" in tok ? ((tok.data as { t?: string }).t ?? null) : null;
};
eq("product_list_card 带出卡型", tOfFirst(J({ type: "product_list_card", items: [{ itemId: "1" }] })), "product_list_card");
eq("table_card 带出卡型", tOfFirst(J({ type: "table_card", rows: [
  { label: "价格", cells: [{ columnId: "1", text: "¥9" }, { columnId: "2", text: "¥8" }] }] })), "table_card");
eq("product_compare_card 与 table_card 区分得开", tOfFirst(J({ type: "product_compare_card", items: [
  { itemId: "1", 规格: "64G" }, { itemId: "2", 规格: "128G" }] })), "product_compare_card");
eq("ask_card 带出卡型", tOfFirst(J({ type: "ask_card", q: "要哪种？", options: ["A", "B"] })), "ask_card");
eq("button_horizontal 带出卡型", tOfFirst(J({ type: "button_horizontal", buttons: ["A", "B"] })), "button_horizontal");
eq("view_more_card 带出卡型", tOfFirst(J({ type: "view_more_card", categoryList: [
  { tagName: "a", itemIds: ["1"] }] })), "view_more_card");
// 手写的 `::product{...}` 不走新协议，本来就没有模型侧卡型 → 不带 t，前端不出角标
eq("手写指令不带卡型", tOfFirst('::product{"id":"1"}'), null);

// 分组边界：渲染层把连续的 ::product 拼成一排，靠块序号断开。
// 两张卡挨着出、中间一个字正文都没有时，光看连续性会并成一组——
// 那样 product_list_card 和连着出的 product_single_card 就长得一模一样了。
eq("相邻两块的商品卡块序号不同", (() => {
  const two = J({ type: "product_list_card", items: [{ itemId: "1" }, { itemId: "2" }] }) +
    J({ type: "product_single_card", itemId: "9" });
  return parseDirectives(normalizeGuiProtocol(two))
    .filter((x) => x.kind === "product")
    .map((x) => [(x.data as { b?: number }).b, (x.data as { t?: string }).t]);
})(), [[1, "product_list_card"], [1, "product_list_card"], [2, "product_single_card"]]);
eq("手写指令没有块序号", (() => {
  const t = parseDirectives('::product{"id":"1"}')[0];
  return t.kind === "product" ? ((t.data as { b?: number }).b ?? null) : "?";
})(), null);

setLanguage("en");
const englishSelector = parseDirectives(normalizeGuiProtocol(J({ type: "shop_card" })))[0];
eq("English built-in selector prompt", englishSelector.kind === "select" && englishSelector.data.hint, "Choose a store");
const userQuestion = parseDirectives('::ask{"q":"继续吗？","options":["继续","停止"]}')[0];
eq("User-authored question stays in its original language", userQuestion.kind === "ask" && userQuestion.data.q, "继续吗？");

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
