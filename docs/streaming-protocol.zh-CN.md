# Web 流式输出：方案设计

[English](streaming-protocol.md) · 简体中文

一次对话从模型吐第一个 token 到浏览器渲染出商品卡，中间经过四层协议。四层各管一件事、
可以分别演进——换传输方式不影响事件定义，加一种卡片不影响恢复逻辑。

```
浏览器                                   服务端
  │                                        │
  │ POST /api/chat  { message, sessionId, agentId, imageDataUrl?, … }
  │ ───────────────────────────────────────▶
  │                                        │  pi AgentSession.prompt()
  │                                        │      │ AgentSessionEvent
  │                                        │      ▼
  │                                        │  ThinkSplitter  ← 还原内联 <think>
  │                                        │      ▼
  │                                        │  mapEvent       ← 收敛成 15 种 ClientEvent
  │                                        │      ▼
  │                                        │  TurnTiming     ← 补发分阶段耗时
  │                                        │      ▼
  │        SSE: data: {…}\n\n              │  enqueue ──┬─▶ 写 SSE 流
  │ ◀───────────────────────────────────────         └─▶ 落盘 events.jsonl
  │                                        │
  ▼
reduceEvent → MsgPart[] → parseDirectives → React 渲染
```

---

## 第 ① 层：传输 —— SSE，一帧一 JSON

```
data: {"type":"token","text":"为你挑了三款"}\n\n
data: {"type":"tool_start","id":"call_abc","tool":"search_products","arg":"跑步鞋"}\n\n
```

服务端用 hono 的 `streamSSE`；前端**手写解帧**（`web/src/api.ts`）：`getReader()` +
`TextDecoder` 累积进 buffer，按 `\n\n` 切帧，取 `data:` 行拼起来 `JSON.parse`。

**为什么不用 `EventSource`**：要 POST 带商品图（`imageDataUrl` 可能几百 KB），
而 `EventSource` 只支持 GET。

### 双写：这一层最关键的设计

`enqueue()` 同时做两件事——写 SSE 流 + 追加到
`data/tenants/<t>/sessions/<sessionId>.events.jsonl`：

```ts
const enqueue = (data) => {
  if (type !== "ping" && type !== "session") logEvent(tenantId, sessionId, data);
  if (aborted) return;                       // 客户端断了：只落盘，不写流
  chain = chain.then(() => stream.writeSSE({ data: JSON.stringify(data) })).catch(() => {});
};
```

配合「**客户端断开不 abort 正在跑的 turn**」，效果是：浏览器关掉，模型继续跑完、事件继续落盘，
重连后拉这份轨迹就能补全。出片这类几分钟的任务，用户切走再回来不会丢结果。

`chain` 是个 promise 链——保证写入顺序，不会因为并发 `writeSSE` 而乱序。

---

## 第 ② 层：事件 —— 15 种 `ClientEvent`

真源 `server/src/sse.ts`，前端 `web/src/api.ts` 有一份手工镜像（改一处要同步两处）。

| 组 | 事件 | 说明 |
|---|---|---|
| 文本流 | `token` · `thinking` | 增量 |
| 工具 | `tool_start` · `progress` · `tool_end` | `arg`=气泡标题用的短标识，`args`=完整入参 JSON（折叠展示） |
| 产物 | `video` · `image` · `audio` · `products` | |
| 业务回执 | `script` · `script_matched` | 生成视频的脚本、匹配到的剧本 |
| 计量 | `phase` · `usage` | 分阶段耗时、token 账单 |
| 收尾 | `error` · `done` | |

**除 `token`/`thinking`/`phase`/`usage`/`done` 外都带 `id`**——就是 pi 的 `toolCallId`。
并行调 4 个工具时，各自的 `progress`/`tool_end` 靠它归位：

```ts
export function updTool(parts, id, fn) {
  return parts.map((p) => (p.kind === "tool" && p.id === id ? fn(p) : p));
}
```

### mapEvent：把 pi 的事件收敛成这 15 种

只认 7 类 pi 事件（`message_update` / `tool_execution_start|update|end` / `message_end` /
`auto_retry_start` / `agent_end`），其余丢弃。收敛而不是透传，是为了让前端只依赖一份**稳定的**
契约——pi 升级加了新事件类型，前端不用动。

### ThinkSplitter：在这一层之前

有的端点流式把 `<think>…</think>` 当正文增量吐出来（非流式却分离成 `reasoning_content`），
`ThinkSplitter` 把它还原成 `thinking` 事件。放在 SSE 层而不是前端，是因为这里最上游——
修一次，前端折叠、轨迹落盘、语料导出、judge 取材全都自动对上。

难点是**标签会被切碎**（第一个增量可能就是 `<think>用户`）。做法是尾部留缓冲：只要当前尾巴
还可能是某个标签的真前缀就先不发；流结束无条件 flush，宁可露出半个标签也不吞内容。

### TurnTiming：耗时为什么在服务端算

`ev` 记录不带时间戳，断线重连时事件是**瞬间灌回**的——前端按到达时间算出来全是 0。
把耗时嵌进事件本身（`phase`），重放才能拿到和实时完全一样的数字。

各段起点取「上一段的终点」而非「本段第一个 delta 的时刻」，这样各段首尾相接、加起来正好
等于轮总计，模型思考前的等待也不会凭空消失。

---

## 第 ③ 层：恢复 —— `AttachRecord` 包在事件外面

```
GET /api/session/:id/attach
  {"t":"turn","userText":"推荐显瘦连衣裙","ts":…}   ← 消息边界
  {"t":"ev","data":{ …ClientEvent… }}              ← 内层就是第 ② 层
  {"t":"live"}               回放完，那轮仍在跑 → 后面继续来实时事件
  {"t":"end","live":false}   回放完，没有在跑的 turn → 可以收流
  {"t":"ping"}               15s 心跳
```

### 消息边界的唯一真源

**一条助手消息 = 一个 turn**，而 turn 边界不是从事件流里猜的，是显式写下的：
`logTurnStart()` 在 `session.prompt()` **之前**落一条 `turn` 行，之后所有事件都归入这一轮。

前端见 `t:"turn"` 就 push 一条 user + 一条空 assistant，`curIdx` 指向后者。
实时流路径更简单——发消息时前端自己先建好那条空 assistant，流里的事件直接往它身上打。

### attach 的三段式

```
① 回放已落盘记录（下标即 seq）
② 补发回放期间到达的实时记录（按 seq 去重）
③ 还有 turn 在跑 → 发 {"t":"live"} 后挂着；没有 → 发 {"t":"end"} 收流
```

回放期间到达的实时事件先攒在 `pending` 里，回放完按 seq 去重补发——否则会漏掉
「正在回放时刚好产生」的那几条。

---

## 第 ④ 层：文本内的 GUI 指令

卡片**不走 SSE 事件，走正文里的标记**：

```
::product{"id":"123","pitch":"…","tags":[…]}
::compare{"ids":[…],"rows":[…]}
::ask{"q":"往哪个方向再挑挑？","options":[…]}
```

新协议 `<<<JSON …presentationOutput… JSON>>>` 由 `normalizeGuiProtocol` 在解析入口翻成
老协议，**渲染层完全不用改**；文本里没有 `<<<JSON` 时零开销直接返回。

### 为什么卡片走文本而不走事件

因为**卡片位置必须和正文交错**：

```
为你挑了三款…
**轻量透气**
夏天穿不闷
[卡片]
**厚底缓震**
久站更省力
[卡片]
```

做成独立事件的话，前端得自己维护「这张卡插在哪两段文字之间」；文本内联天然带位置。
代价是要处理流式截断。

### 两个必须知道的点

**载荷解析用花括号配对扫描，不能用正则。** 载荷是嵌套 JSON、还带转义引号，
正则一定切错（`matchBrace`，跳过字符串内的花括号）。

**流式会切到半截。** `::product{"id":"12` 这种要渲染成骨架而不是把半截 JSON 刷屏，
所以 Token 里有 `kind:"pending"`；流结束仍未闭合（模型被截断）就退回原文显示，不静默吞内容。
结尾只吐了半个指令名（`::pro`）也要藏住，否则字符会一个个往外蹦。

### 商品明细走 `products` 事件，卡片只存 id

两条路分开：`products` 事件把明细写进 `productStore`（localStorage 精简快照，上限 400 条，
不存 attrs/reviews/images 这些几 KB 的字段），卡片标记里只有 `id`，渲染时按 id 查库。

不这么分的话，会话体积会因为内联几十份商品明细而翻几倍。查不到时显示
「明细未加载 —— 点↻重新同步」，而不是渲染成空卡。

---

## 一个 reducer，三条路径

```
实时流（App.tsx）─┐
断线重放（attach）─┼─▶ reduceEvent(parts, event, onProducts) ─▶ MsgPart[]
分享页（SharePage）┘
```

三条路径喂进去的是同一批 `ClientEvent`，产出的 `parts` 因此**零漂移**——分享页、管理页预览、
重连补全看到的和实时一模一样。这是刻意的设计，不是巧合。

`products` 有副作用（写商品库），所以用回调 `onProducts` 外置，让 reducer 保持纯函数、
不依赖 store。

### 消息内部怎么分段

一条助手消息是 `MsgPart[]`（思考 / 正文 / 工具 / 产物…），切段靠 `appendDelta`：

```ts
// 末尾同类型就拼接，否则新起一段 —— 保证时间线顺序
if (last && last.kind === kind) return [...parts.slice(0, -1), { ...last, text: last.text + text }];
return [...parts, { kind, text }];
```

「思考 → 正文 → 调工具 → 又正文」自然切成 4 段，连续 token 并进同一段。**顺序即数组顺序**，
不需要额外序号。

### 恢复路径的节流

回放可能上万条事件，逐条 `setState` 会卡死，所以攒 **80ms 一帧**再 `setMessages`。
实时流不需要（事件本来就是按模型速度来的）。

---

## 已知的脆弱点

**`phase` 靠 `stampLast` 找归属。** 服务端在一段结束后才补发耗时，前端从尾部倒着找第一个
同 kind 的 part 打上去。这依赖「补发时该段仍是最后一个同类型的」——目前成立，但若将来有
事件能在 phase 之后、同类型 part 之前插进来，耗时会打错地方。

**前端的 `ServerEvent` 是手工镜像。** 服务端 `ClientEvent` 改了要同步改前端，没有编译期约束。
目前两边一致（前端多一个 `session`，那是首帧回传 sessionId，不经 `mapEvent`）。

**`token` 里的 GUI 指令没有转义机制。** 用户输入里若出现 `::product{`，会被当成指令解析。
实践中没遇到过，但不是不可能。
