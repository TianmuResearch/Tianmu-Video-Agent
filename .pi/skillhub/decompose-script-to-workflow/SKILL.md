---
name: decompose-script-to-workflow
description: 把自然语言剧本指令转成一份可执行的工作流——由 gen_image / tts / gen_video / concat / assemble 节点按脚本需要灵活组合成的 DAG（「先生图锁一致性→逐拍生视频→逐拍口播→组装」只是最常见的一种形态，可自由增删改连），一次性交 execute_workflow 在服务端跑完并返回成片。触发条件（满足任一即用本技能）：① 视频要求时长 > 15 秒（generate_video 单次上限 15 秒，超过必须分镜拼接）；② 用户明确要求「工作流/多步/分镜/分步生成再拼接」；③ 指定的视频后端较弱（tianmu-video 单次质量偏弱）。输入是 video-generation 已产出并用户确认的【完整视频脚本】；不重做商品理解/选题/脚本设计——只替换"一次性 generate_video"这最后一步的渲染方式，由 video-generation 第 6 步转入。
---

# decompose-script-to-workflow：完整脚本 → 拆成 DAG → 交引擎一次跑完

你**不是**从头设计视频。上游 `video-generation`（配合选品/拆解）已产出并**用户确认过一份完整视频脚本**。你的职责：把这份脚本**翻译成一份声明式 workflow spec（DAG）**，一次性交 `execute_workflow` 工具——它在服务端拓扑序自动跑完「生图→生视频→TTS→组装」，逐节点发进度、返回成片。

## 何时用本技能（满足任一即触发，由 video-generation 第 6 步转入）
1. **时长 > 15 秒**：`generate_video` 单次上限 15 秒，更长的视频**物理上必须**拆成多拍（每拍 ≤15s）再拼接——无论后端强弱。
2. **用户明确要工作流/多步/分镜/分步生成再拼接**。
3. **后端较弱**（`tianmu-video` 单次质量偏弱）：用"分步"换整体质量。

> 触发 ① ②（强后端做长视频/用户要分步）时，每拍仍用当前选定后端生成（画质靠后端）；触发 ③（弱后端）时靠 image-first 逐拍锁画面。跨拍一致性都靠先生图、复用首帧。

> **复用优先**：商品理解、选题、结构骨架、脚本设计**全部沿用上游成果，绝不重做**。
> **与手工多步的区别**：不再逐个工具调用逐拍生成，而是**一次把整张 DAG 交引擎**；你负责"拆得对"，执行交引擎。

## ⚠️ 前提：必须先有一份完整确认的脚本
输入是 video-generation 产出、**用户已确认**的完整脚本（分镜时间线 + 每拍画面/口播 + BGM 风格 + 时长/画幅）。
**若还没有 → 先回 `video-generation` 把完整脚本设计出来并让用户确认，再来拆工作流。不要跳过完整脚本直接拆分镜。**

## 核心：把脚本拆成节点，按需连成 DAG
工作流是 5 类节点的**灵活组合**，不是固定管线——按脚本实际需要增删、改连、调依赖：

- `gen_image`：生图（画面/构图/光影/风格；**画面文字/卖点大字放这里**让图像模型渲染）。
- `gen_video`：生视频；图生视频时 `first_frame` 引用某 `gen_image`，纯文生视频可不引用。
- `tts`：口播/台词合成；`gen_video` 用 `duration_from` 引用它可**按口播实测时长定视频时长**。
- `trim_audio`：把一条音频（BGM/口播）切一段（`audio` 源引用 + `start`/`duration`/`end`）→ 纯 wav。
- `concat`：多段视频首尾相接。
- `assemble`：逐拍 `{video, voice}` 口播对齐 + 可选 BGM。

> **BGM 分段驱动**（音驱后端 tianmu-video 卡点用）：给定一条整曲 BGM，用多个 `trim_audio` 按拍**连续切段**（seg1=0-3s、seg2=3-6s…），每拍 `gen_video` 的 `audio` 引用对应 `$seg` 做音驱——这样各拍动作卡在该段 BGM 上，`concat` 后 BGM 连续、卡点对齐。

**引用（`$node`/`@product`/`/media`）想怎么连就怎么连**：可跳过生图直接文生视频、可无口播、可某几拍复用同一张图、可先 concat 再 assemble 配一条整片 BGM、可多图拼成图集视频……下面「步骤/示例」给的是**最常见的两种形态（带口播 / 不带口播），当模板参考，不是唯一解**。拆得对不对以「能表达该脚本」为准。

> 常见默认形态（tianmu-video image-first + AI2V 音驱）：每拍 `gen_image → gen_video`，`gen_video` 传 `audio` 驱动（口播用 `$tts`、无口播用 BGM 段 `$seg`）→ 末端 `assemble`（口播）/`concat`（无口播）。多数带货脚本用它即可；特殊脚本按上面自由组合。

## 步骤

### 1. 确认已有完整脚本
有 → 进第 2 步；没有 → 先转 `video-generation` 做出完整脚本并确认。同时 `read` 加载**本技能目录下的 `tianmu-video-prompt-enhance.md`**（tianmu-video 每拍两段 prompt 的写法权威）。

### 2. 列「三轨拆解表」并展示确认
把完整脚本按分镜拆成一张表，每拍一行：

| 拍 | 时长 | 静态画面 prompt(→gen_image) | 视频动态 prompt(→gen_video, 仅动作+运镜) | 口播文案(→tts) |
|---|---|---|---|---|

再加整片：BGM 风格、画幅(默认 9:16)。**把这张表展示给用户确认"怎么拆"**（脚本本身上游已确认，不必重复整段）。这是**编排前的确认门**——引擎一旦执行就自动跑完整条，所以确认放在这里。
- `tianmu-video` 每拍时长最短 **2s**（音驱时按音频推导）；画面简单（一主体·一动作·单一运镜）；**画面 prompt 不含任何文字之外的复杂排版**。
- 一致性：跨拍同一商品/角色时，**多拍复用同一张 `gen_image` 的产物**作 first_frame（或首帧用 `@product` 会话商品图）。

### 3. 构造 workflow spec，一次交 execute_workflow
确认后，把拆解表翻译成 spec 调 `execute_workflow`。

**引用语法**：`$节点id`=该节点产物、`@product`=会话商品图、`/media/xxx`·`https`=字面地址。`result` 指向末端组装节点。

**带口播**（每拍 gen_image + tts + gen_video + 末 assemble）：
```json
{
  "version": 1,
  "output": { "width": 720, "height": 1280, "fps": 30 },
  "nodes": [
    { "id": "img1", "type": "gen_image", "params": { "prompt": "该拍首帧画面（含卖点大字）", "reference": "@product" } },
    { "id": "tts1", "type": "tts", "params": { "text": "第一拍口播文案", "gender": "female" } },
    { "id": "vid1", "type": "gen_video", "params": { "prompt": "动作+运镜（不复述画面）", "first_frame": "$img1", "duration_from": "$tts1", "generate_audio": false, "ratio": "9:16" } },

    { "id": "img2", "type": "gen_image", "params": { "prompt": "第二拍首帧", "reference": "$img1" } },
    { "id": "tts2", "type": "tts", "params": { "text": "第二拍口播", "gender": "female" } },
    { "id": "vid2", "type": "gen_video", "params": { "prompt": "第二拍动作+运镜", "first_frame": "$img2", "duration_from": "$tts2", "generate_audio": false } },

    { "id": "final", "type": "assemble", "params": {
        "shots": [ { "video": "$vid1", "voice": "$tts1" }, { "video": "$vid2", "voice": "$tts2" } ]
    } }
  ],
  "result": "$final"
}
```

**不带口播**（每拍 gen_image + gen_video + 末 concat）：把 `tts` 节点去掉、`gen_video` 用显式 `duration`、末端换 `concat`：
```json
{
  "nodes": [
    { "id": "img1", "type": "gen_image", "params": { "prompt": "…", "reference": "@product" } },
    { "id": "vid1", "type": "gen_video", "params": { "prompt": "…", "first_frame": "$img1", "duration": 8, "ratio": "9:16" } },
    { "id": "img2", "type": "gen_image", "params": { "prompt": "…", "reference": "$img1" } },
    { "id": "vid2", "type": "gen_video", "params": { "prompt": "…", "first_frame": "$img2", "duration": 8 } },
    { "id": "final", "type": "concat", "params": { "videos": ["$vid1", "$vid2"] } }
  ],
  "result": "$final"
}
```

- **tianmu-video 是 AI2V（默认音驱，务必遵守）**：每拍 `gen_video` 都要传 `audio` 来驱动、**不让它自己生成音频**。有口播→`audio` 引该拍 `$tts`（口型跟随），末端 `assemble` 该拍 `voice` 留空（音驱已含人声，避免叠两遍）；无口播→`audio` 引 BGM 段 `$seg`（`trim_audio` 切段），末端 `concat`。时长按音频推导、不必给 `duration`。上面「带口播」示例里的 `generate_audio:false` 是针对非音驱后端；用 tianmu-video 时改成 `audio:$ttsN`。
- 有 BGM 素材才在 `assemble` 加 `bgm`（当前一般留空）。

### 4. 呈现 + 局部迭代
引擎逐节点推进度、最后给出成片，播放它。工具返回里带 **`[各节点产物]`**（`nodeId=/media/...`），记住它——局部重生要用。

**局部重生（改某一拍别整条重跑）**：`execute_workflow` 返回后每个节点的产物都留在 `/media`。要改某拍时：**重发同一份 spec**（把该节点的 prompt/文案改掉），并用 **`reuse` 参数**把**未改动**的节点 pin 到上一轮的 `/media` 产物——形如 `{"img1":"/media/a.png","tts1":"/media/b.wav","vid1":"/media/c.mp4",...}`。引擎会跳过 pin 的节点，**只重跑没进 reuse 的节点（改动节点及其所有下游）**。
- 关键：**改动节点、以及它的所有下游节点，都不要放进 reuse**（放了就会沿用旧产物、改不动）。例：改第 3 拍 `gen_image` 的 prompt → 不 pin `img3`，也不 pin 依赖它的 `vid3` 与末端 `final`；其余全 pin。
- 只想对成片做裁剪/替换等表层编辑，用 `media_edit`，不必重跑工作流。

## 注意
- 每拍尽量简单（一主体一动作一运镜）。复杂/混沌物理（飞溅、爆裂、碎裂）出来是假的，
  **换掉这个动作**，改用单一、连续、可控的动作（流动、扩散、渗出、翻面）。
- `tianmu-video` 默认 **AI2V 音驱**：每拍传 `audio`（口播用 `$tts`、无口播用 BGM 段 `$seg`）驱动出片，**不自生成音频**；口播拍 `assemble` 的 `voice` 留空，无口播拍末端 `concat`。
- 跨拍商品一致：复用同一张首帧图（`first_frame` 引用同一 `$img`），或让后一拍 `gen_image` 的 `reference` 引用前一拍的图。
- 时长：带口播时 `gen_video` 用 `duration_from` 引用 tts，引擎取其实测时长（向上取整、clamp 到后端范围）；组装时口播会被自动补/裁到该拍视频真实时长，音画对齐。
- 「怎么拆」的确认门要真正停下等用户回复；确认后再构造 spec 执行。
