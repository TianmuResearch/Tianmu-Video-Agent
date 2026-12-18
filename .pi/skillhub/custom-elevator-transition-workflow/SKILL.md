---
name: custom-elevator-transition-workflow
description: 「电梯变装卡点」穿搭爆款的**工作流分步版**——不再单次 generate_video，而是把同一件【商品】的 5 套穿搭（一衣多穿）逐拍拆成 gen_image→gen_video，组成一份 DAG 交 execute_workflow 一次跑完再拼接。固定机位正对电梯门、中心对称构图、门框天然画框；每拍鼓点硬切、无口播纯卡点 BGM、画面零文字。默认后端 tianmu-video（AI2V：音频+首帧驱动出片）——本剧本无口播，故用自带 BGM 分段逐拍驱动、卡点对齐。适合弱后端靠 image-first 逐拍锁画面与一致性，或需要「分步生成再拼接」时使用。

# 退出模型自动候选：剧本由服务端命中时注入全文（见 server/src/scripts.ts）
disable-model-invocation: true

# ── 剧本库元数据（pi 忽略未知键，仅剧本库前端使用）──
kind: script
title: "电梯变装卡点·工作流分步版"
summary: "5 套 Look 逐拍 gen_image→gen_video 组成 DAG，交 execute_workflow 跑完再拼接"
category: ["服饰内衣", "女装"]
categoryIds: ["1000", "1001"]
tags: ["电梯变装", "一衣多穿", "工作流", "分步生成", "无口播", "需模特"]
keywords: ["电梯", "变装", "换装", "一衣多穿", "女装", "工作流", "分步", "execute_workflow", "弱后端", "tianmu-video"]
duration: 15
ratio: "9:16"
pipeline: image-to-video
tier: budget
---

# 电梯变装卡点 · 工作流分步版（DAG → execute_workflow）

「电梯变装卡点」一衣多穿爆款：电梯间换装、固定机位正对电梯门、门框天然画框、鼓点硬切、无口播纯卡点 BGM、画面零文字。本技能是它的**工作流分步形态**——把 5 套 Look **逐拍拆成 `gen_image → gen_video`**，组成一份 workflow spec，**一次交 `execute_workflow`** 在服务端跑完，末端 `assemble`/`concat` 拼成成片。你照本文件的骨架填占位符即可，不必从零设计。

## 何时用本技能
- 视频后端是 **tianmu-video 弱后端**（单次质量偏弱，靠逐拍 image-first 锁画面与一致性更稳）；
- 用户明确要「分步/分镜/工作流」；或想逐拍单独迭代（改哪拍只重跑哪个节点）。
- **卡点**：默认后端 tianmu-video（AI2V）走下方「BGM 分段驱动」把自带 BGM 切段逐拍驱动，卡点基本对齐；分步硬切拼接非严格卡点，要极致音乐卡点用强后端一镜到底更稳。

## 适用场景
女装/服饰类商品（连衣裙/套装/外套/T恤+裤装等）的**一衣多穿**换装种草竖屏视频：同一件【商品】贯穿全部 Look，只换外搭/配饰/鞋包，一致性最稳、商品露出最大。

## 原视频特点（照着谁复刻）
固定机位正对电梯门、中心对称构图，电梯门框天然形成舞台画框；模特从电梯深处走向镜头全身入画；每 2-3 秒换一套造型，按「日常→气场→纯享/主推→温柔→酷飒」的风格反差排布；暖黄电梯顶光 + 金属冷灰背景冷暖对比，突出衣物垂坠与剪裁；全程无口播、强节奏 Hip-Hop/Trap BGM、画面零文字零贴纸。

## 需要用户提供的输入
- 【商品】+ 首帧参照（商品主图/模特上身图；没有先选品 + download_media 转本地地址）；
- 【套数与搭配】默认 5 套（可 3-5 套）；
- 【风格基调】默认「日常→气场→纯享→温柔→酷飒」反差梯度；
- 【模特气质】默认 25 岁上下时尚女模特；
- 【BGM 素材】**默认无需提供**：本技能自带一条 15s 卡点 BGM（正好铺满 5 拍），末端 `assemble` 默认用它 —— 引用固定写 `skill:custom-elevator-transition-workflow/bgm/elevator-transition-bgm.m4a`。用户若另给 BGM（`/media/xxx` 或 https），就用用户那条覆盖默认。

## 固定结构骨架（15s 竖屏 9:16，5 拍，每拍一套 Look）
**第 1 拍是「锚点帧」——必须是【商品】单穿完整展示**（无叠穿、无外搭遮挡、全身入镜），因为后面 4 拍都从它派生（见下方「一致性靠依赖链锁死」）。所以排布从「纯享完整展示 → 逐拍叠搭变化」走：

| 拍 | 时长 | 一衣多穿（连衣裙为例） |
|---|---|---|
| 1 | ~3s | **【商品】单穿完整展示**（无叠穿无遮挡、全身入镜，作后续所有拍的锚点）+ 细项链 + 高跟 |
| 2 | ~3s | 【商品】+ 白T叠穿 + 小白鞋 + 帆布包（日常休闲） |
| 3 | ~3s | 【商品】+ 廓形西装 + 墨镜 + 公文包（通勤气场） |
| 4 | ~3s | 【商品】+ 浅色针织开衫 + 珍珠（温柔约会） |
| 5 | ~3s | 【商品】+ 皮衣 + 金属链条包（酷飒），定点 pose 定格 |

机位：固定机位正对电梯门、中心对称、全景全身；每拍模特站电梯深处/走向镜头，卡点硬切换 Look。

## 逐拍两段 prompt（拆到工作流的两类节点）
- **`gen_image`（该拍首帧场景图，带商品）**：**背景**电梯轿厢、暖黄顶光 + 金属冷灰内壁、**电梯门框作天然画框**；**构图**固定机位正对电梯门、中心对称、模特全身入画；该拍的服装/搭配写清楚（商品处以参照图为准，不堆外观文字）。**画面零文字。**
  - **⚠️ 第 1 拍（锚点帧）必须让【商品】完整露出**：单穿、无叠穿、无外搭遮挡、模特全身入镜，把这件衣服的版型/颜色/关键细节干净完整地拍出来。原因见下——**锚点帧一旦被遮挡，后面每一拍继承到的商品都会走样**：模型只能「脑补」被挡住的部分，一拍传一拍越偏越远，最终成片里的衣服可能已不是原商品。所以宁可把叠搭/外搭都留到第 2 拍以后。
- **`gen_video`（图生视频，仅动作+运镜）**：不复述画面，只讲模特怎么走/怎么收。tianmu-video 是 **AI2V**：本拍传 `audio=$segN`（该拍 BGM 段）来驱动出片，**不要让它自己生成音频**。用英文写。下面是本剧本实战调出来的写法（照 spec 里的 vid1–vid5 范例填），几条硬规则：
  - **① 以 `Static fixed camera, no camera movement.` 开头**——tianmu-video 默认爱自加推拉/环绕运镜，把「固定机位正对电梯门」毁掉；只有显式压死机位才稳。
  - **② 真实速度、禁慢动作**：写 `at a normal real-time pace, no slow motion`，否则容易出慢镜/拖沓，跟不上卡点 BGM。
  - **③ 自然身体动态**：`arms swinging loosely and naturally with each step, shoulders relaxed, long hair swaying softly`——不写这些会僵硬像纸片人；每拍再点一个和该套搭配相关的小动作（帆布包在肩上晃/抬手扶墨镜/长裙轻摆等）。
  - **④ 转场机制（第 1–4 拍）**：结尾统一 `As she comes close to the camera she turns slightly to one side and keeps walking past the lens; the shot ends mid-motion while she is slightly turned sideways, no pause, no pose.`——走近后略侧身、走过镜头、**动作中收尾不停顿不摆 pose**，这样硬切到下一拍出画自然、卡点更顺。
  - **⑤ 收尾拍（第 5 拍）**：不再走过镜头，而是 `comes to a natural stop facing the camera near the doorway, plants her feet, then slowly lifts her chin and tilts her head upward with a cool effortless attitude`——走到门口自然站定 + 昂首定格收尾。

**一致性靠依赖链锁死（本剧本的命脉，构造 spec 时依赖关系比 prompt 措辞更要紧）**：
- 第 1 拍 `gen_image` 的 `reference = @product`（会话商品图）→ 产出**干净完整的锚点帧 `$img1`**（商品全露、同模特、同电梯场景）。
- 第 2-5 拍 `gen_image` 的 `reference` **一律引用同一张 `$img1`**（不是 `@product`、也不是「上一拍」）——全部挂到这张锚点帧上，才能锁住「同一件商品 + 同一个模特 + 同一处电梯场景」，各拍只叠不同外搭。
- 每拍 `gen_video` 的 `first_frame` 引用**本拍**的 `$imgN`（vid1←img1、vid2←img2…），不要跨拍错引。

## 执行流程

### 1. 备好脚本与首帧参照
拿到【商品】+ 商品图；按结构表 + 逐拍两段 prompt 把 5 拍填好，**展示「怎么拆」给用户确认**（用户明确免确认可直接跑）。这是编排前的确认门——引擎一旦执行就跑完整条。

### 2. 构造 workflow spec，一次交 execute_workflow（**依赖关系是重点**）
tianmu-video 是 **AI2V（音频 + 首帧驱动出片）**：每拍 `gen_video` 都要传一条 `audio` 来驱动，**绝不让它自己生成音频**。本剧本**无口播**，所以用**自带 BGM 分段**逐拍驱动（有口播的剧本才用逐拍 `tts` 段驱动，本剧本用不到）。

#### 默认打法 · BGM 分段 AI2V 驱动（tianmu-video）
把**同一条自带 BGM**用 `trim_audio` 按拍切成 **5 段连续片段**（seg1=0–3s、seg2=3–6s…seg5=12–15s，正好铺满 15s），每拍 `gen_video` 用 `audio=$segN` 驱动——tianmu-video 按该段音频**推导时长、把动作卡在这段 BGM 上**；末端 `concat` 首尾相接，5 段拼回完整 BGM、卡点自然对齐。**先把依赖连对，再填 prompt**：`img1←@product`（完整锚点）、`img2..img5←$img1`（全挂锚点）、`vidN.first_frame←本拍$imgN`、`vidN.audio←$segN`。骨架：

```json
{
  "version": 1,
  "output": { "width": 720, "height": 1280, "fps": 30 },
  "nodes": [
    { "id": "seg1", "type": "trim_audio", "params": { "audio": "skill:custom-elevator-transition-workflow/bgm/elevator-transition-bgm.m4a", "start": 0,  "duration": 3 } },
    { "id": "seg2", "type": "trim_audio", "params": { "audio": "skill:custom-elevator-transition-workflow/bgm/elevator-transition-bgm.m4a", "start": 3,  "duration": 3 } },
    { "id": "seg3", "type": "trim_audio", "params": { "audio": "skill:custom-elevator-transition-workflow/bgm/elevator-transition-bgm.m4a", "start": 6,  "duration": 3 } },
    { "id": "seg4", "type": "trim_audio", "params": { "audio": "skill:custom-elevator-transition-workflow/bgm/elevator-transition-bgm.m4a", "start": 9,  "duration": 3 } },
    { "id": "seg5", "type": "trim_audio", "params": { "audio": "skill:custom-elevator-transition-workflow/bgm/elevator-transition-bgm.m4a", "start": 12, "duration": 3 } },

    { "id": "img1", "type": "gen_image", "params": { "prompt": "电梯轿厢暖黄顶光金属冷灰内壁，门框作画框，中心对称固定机位，模特全身站电梯深处，【商品】单穿完整展示（无叠穿无外搭遮挡，版型颜色细节干净完整）+细项链+高跟，画面零文字", "reference": "@product" } },
    { "id": "vid1", "type": "gen_video", "params": { "prompt": "Static fixed camera, no camera movement. The model takes long confident runway strides from inside the elevator straight toward the camera, arms swinging loosely and naturally with each step, shoulders relaxed, long hair swaying softly, at a normal real-time pace, no slow motion. As she comes close to the camera she turns slightly to one side and keeps walking past the lens; the shot ends mid-motion while she is slightly turned sideways, no pause, no pose.", "first_frame": "$img1", "audio": "$seg1", "ratio": "9:16" } },

    { "id": "img2", "type": "gen_image", "params": { "prompt": "同场景同模特，【商品】+白T叠穿+小白鞋+帆布包，日常休闲，画面零文字", "reference": "$img1" } },
    { "id": "vid2", "type": "gen_video", "params": { "prompt": "Static fixed camera, no camera movement. The model takes brisk confident strides from inside the elevator straight toward the camera, both arms swinging loosely and naturally with each step, her canvas tote swaying on her shoulder, long hair flowing softly, at a normal real-time pace, no slow motion. As she comes close to the camera she turns slightly to one side and keeps walking past the lens; the shot ends mid-motion while she is slightly turned sideways, no pause, no pose.", "first_frame": "$img2", "audio": "$seg2" } },

    { "id": "img3", "type": "gen_image", "params": { "prompt": "同场景同模特，【商品】+廓形西装+墨镜+公文包，通勤气场，画面零文字", "reference": "$img1" } },
    { "id": "vid3", "type": "gen_video", "params": { "prompt": "Static fixed camera, no camera movement. The model takes long confident runway strides from inside the elevator straight toward the camera, arms swinging loosely and naturally with each step, briefly raising one hand to touch her sunglasses midway before her arm swings back naturally, long hair moving softly, at a normal real-time pace, no slow motion. As she comes close to the camera she turns slightly to one side and keeps walking past the lens; the shot ends mid-motion while she is slightly turned sideways, no pause, no pose.", "first_frame": "$img3", "audio": "$seg3" } },

    { "id": "img4", "type": "gen_image", "params": { "prompt": "同场景同模特，【商品】+浅色针织开衫+珍珠配饰，温柔约会，画面零文字", "reference": "$img1" } },
    { "id": "vid4", "type": "gen_video", "params": { "prompt": "Static fixed camera, no camera movement. The model takes soft yet confident strides from inside the elevator straight toward the camera, arms swinging loosely and naturally with each step, shoulders relaxed, her long skirt swaying lightly, long hair flowing softly, at a normal real-time pace, no slow motion. As she comes close to the camera she turns slightly to one side and keeps walking past the lens; the shot ends mid-motion while she is slightly turned sideways, no pause, no pose.", "first_frame": "$img4", "audio": "$seg4" } },

    { "id": "img5", "type": "gen_image", "params": { "prompt": "同场景同模特，【商品】+皮衣+金属链条包，酷飒晚宴，画面零文字", "reference": "$img1" } },
    { "id": "vid5", "type": "gen_video", "params": { "prompt": "Static fixed camera, no camera movement. The model takes strong confident runway strides from inside the elevator straight toward the camera, arms swinging loosely and naturally with each step, shoulders relaxed, long hair moving softly, at a normal real-time pace, no slow motion. She comes to a natural stop facing the camera near the doorway, plants her feet, then slowly lifts her chin and tilts her head upward with a cool effortless attitude, standing tall as the shot ends.", "first_frame": "$img5", "audio": "$seg5" } },

    { "id": "final", "type": "concat", "params": { "videos": ["$vid1", "$vid2", "$vid3", "$vid4", "$vid5"] } }
  ],
  "result": "$final"
}
```

> **依赖自查（构造完 spec 先过一遍）**：① `img1.reference` 是 `@product` 且 prompt 写明「单穿完整展示、无遮挡」？② `img2..img5.reference` 是否**都**指向 `$img1`（没有误写成 `@product` 或上一拍）？③ 每个 `vidN.first_frame` 引本拍 `$imgN`、`vidN.audio` 引本拍 `$segN`？④ `result` 指向末端 `$final`？连错依赖 = 商品/场景漂移或音画错位，比 prompt 写得好不好影响大得多。

- **自带 BGM（默认，无需用户上传）**：所有 `trim_audio` 的 `audio` 源都写 `skill:custom-elevator-transition-workflow/bgm/elevator-transition-bgm.m4a`（引擎解析为技能自带那条 15s BGM）。用户另给 BGM（`/media/xxx` 或 https）就把这几处源地址换成用户那条。
- **切几段就有几拍**：段数 = 拍数；各段**连续无缝**（前段 end = 后段 start），拼回来才是原曲。改拍数就同步改段数与 start/duration。
- **段时长即拍时长**：tianmu-video 传 `audio` 后按音频推导时长（最短 2s），每段 3s → 每拍约 3s；想让某拍长一点就把该段切长一点。
- **不要让 tianmu-video 自己生成音频**：每拍声音一律来自你传入的 `audio` 段；不要写 `generate_audio: true`。末端用 `concat`（各拍已自带该段 BGM，首尾相接即得连续 BGM），**不要再在末端叠一条整片 BGM**，否则声音叠两遍。

#### 备选打法 · 整片 BGM 末端配（非 AI2V 后端 / 图省事）
若后端**不是** tianmu-video（如临时切到 happyhorse 等非音驱后端，它们不吃 `audio` 驱动），或就想图省事不切段：每拍 `gen_video` 静音（`generate_audio:false`、不传 `audio`），末端改用 `assemble` 配一条整片自带 BGM：

```json
{ "id": "final", "type": "assemble", "params": {
    "shots": [ { "video": "$vid1" }, { "video": "$vid2" }, { "video": "$vid3" }, { "video": "$vid4" }, { "video": "$vid5" } ],
    "bgm": "skill:custom-elevator-transition-workflow/bgm/elevator-transition-bgm.m4a", "bgm_volume": 0.9
} }
```

此时把默认打法里的 5 个 `seg*` 节点删掉、每拍 `gen_video` 去掉 `audio`、加 `duration: 3` 与 `generate_audio: false`。代价：各拍时长与鼓点非严格对齐、卡点偏弱。想纯静音后期再配乐，就把末端换成 `concat`（不配 bgm）。

### 3. 呈现 + 局部迭代（改某拍别整条重跑）
引擎逐节点发进度、给出成片，播放它。`execute_workflow` 返回里带 **`[各节点产物]`**（`img1=/media/…`、`vid3=/media/…`…），局部重生要用它。

**改某一拍**：**重发同一份 spec**（把该拍要改的 prompt 改掉），并用 **`reuse` 参数**把**未改动**的节点 pin 到上一轮 `/media` 产物；引擎跳过 pin 的节点、**只重跑没进 reuse 的（改动节点 + 其下游）**。
- 例（改第 3 拍造型）：改 `img3` 的 prompt；`reuse` 里放 `seg1..seg5`、`img1`、`img2`、`img4`、`img5`、`vid1`、`vid2`、`vid4`、`vid5`（各配其 `/media` 地址）；**不要**放 `img3`、`vid3`、`final`（它们要重跑）。这样只重生第 3 拍首帧+该拍视频，再拼一次。
- 只对成片做裁剪/替换，用 `media_edit`，不必重跑工作流。

## 注意事项
- **不要 read 生成的图/视频去「看效果」**：画面对不对让用户看播放器里的成片，或直接问用户哪一拍不对。read 一张图会把整张图塞进上下文，而且**之后每一轮都要重发**。确实要模型看图时只读一张，且优先读缩略图。
- **锚点帧完整露商品**：第 1 拍 `gen_image` 必须让【商品】单穿、无叠穿、无遮挡、全身入镜——它是后 4 拍的唯一参照源，挡住了就一路走样。叠搭/外搭都从第 2 拍起。
- 商品一致性最高优先级：第 1 拍 `reference=@product` 锁商品，第 2-5 拍 `reference=$img1` 锁「同商品+同模特+同场景」；`gen_video` 的 prompt 不复述商品外观。
- 每拍简单（一主体一动作一运镜）——弱后端出好片的关键；不要在一拍里塞多动作。
- **固定机位要在 vid prompt 里显式压死**：每条 `gen_video` 以 `Static fixed camera, no camera movement.` 开头，否则 tianmu-video 会自加运镜、毁掉正对电梯门的固定机位。
- **走位写真实速度**：`gen_video` 里带 `at a natural real-time pace`／`runway catwalk`，防慢动作拖沓、和卡点 BGM 对不上。
- 画面零文字：任何 `gen_image` prompt 都写「画面零文字/零字幕/零贴纸」。
- **内容安全（Seedream 生图）**：吊带/贴身/暴露类措辞（如「吊带背心」「吊带连衣裙」）可能触发图片安全审查报 `HTTP 400: output image may contain sensitive information`。遇到就**换中性措辞重试**（如「无袖上衣」「背心裙」），或把该拍 `reference` 换成上一张已过审的 `$img1`/`/media` 帧再生。
- **首帧可复用已有帧**：某拍要微调走位而画面不变时，可把 `first_frame` 直接指到上一版视频抽出的帧（`/media/edit_thumb_*.jpg` 等）或已生成的 `$img`，无需重生首帧——配合 `execute_workflow` 的 `reuse` 做局部重生。
- **AI2V 音频驱动**：tianmu-video 每拍必须传 `audio` 出片，无口播用 BGM 段、有口播用 tts 段；**不要让它自己生成音频**。默认打法逐拍传 BGM 段，卡点基本对齐；要极致音乐卡点用强后端一镜到底更稳。
- BGM 只来自那一条自带曲：默认打法按段切、`concat` 拼回连续；备选打法用整片 `assemble` 的 `bgm`。两者别混用（别既传 seg 又末端叠整片），避免声音叠两遍。
