---
name: custom-fruit-hook-workflow
description: 水果/生鲜类「视觉锤+卡点微距」爆款的工作流分步版：把「大字视觉锤开场→大小对比→微距食欲快切→模特种草→信任定版」这套无口播卡点结构，拆成 5 拍 gen_image→gen_video 的 DAG，BGM 分段音驱卡点、concat 拼接，交 execute_workflow 一次跑完。当用户想给水果/生鲜/零食类商品做 15s 竖屏无口播卡点带货视频、且后端为 tianmu-video（低成本、需分步保质量与一致性）时使用；换商品批量稳定出片。

# 退出模型自动候选：剧本由服务端命中时注入全文（见 server/src/scripts.ts）
disable-model-invocation: true

# ── 剧本库元数据（pi 忽略未知键，仅剧本库前端使用）──
kind: script
title: "水果视觉锤·卡点微距·工作流分步版"
summary: "大字视觉锤→大小对比→微距食欲→模特种草→信任定版，5拍逐拍生成、BGM分段音驱卡点、concat 拼接"
category: ["食品生鲜", "生鲜果蔬"]
categoryIds: ["3000", "3001"]
tags: ["视觉锤", "微距特写", "工作流", "分步生成", "无口播", "卡点BGM"]
keywords: ["水果", "生鲜", "零食", "微距", "视觉锤", "大小对比", "食欲", "工作流", "分步", "execute_workflow", "弱后端", "tianmu-video"]
duration: 15
ratio: "9:16"
pipeline: image-to-video
tier: budget
---

# 水果视觉锤卡点 · 工作流分步版

复刻「大字视觉锤 + EDM 卡点微距」爆款结构（源自杨梅爆款拆解）的**工作流分步版**：不再单次 generate_video，而是把 5 段拆成 gen_image→gen_video 逐拍生成，BGM 分段音驱卡点、concat 拼接，交 execute_workflow 一次跑完。适合弱后端（tianmu-video）靠 image-first 逐拍锁画面与食欲质感。

## 适用场景
- 品类：水果、生鲜、零食等「靠食欲驱动」的商品（微距特写+爆汁画面最吃这套）；
- 后端为 tianmu-video（AI2V 音驱），要分步生成保质量、保商品一致性时；
- 对标爆款复刻 / 同结构批量换品出片。

## 打法由来
复刻「大字视觉锤 + EDM 卡点微距」爆款（源自杨梅爆款拆解）的五段结构与「大字视觉锤/大小对比/微距食欲/模特种草/信任定版」招牌手法，改为逐拍分步：每拍先出首帧图锁画面与食欲质感，再图生视频只做小幅运镜，BGM 切段逐拍音驱卡点。

## 需要用户提供的输入
- 【商品】：商品图（上传或选品主图，作 @product）+ 商品名；
- 【视觉锤】：一个两字卖点大字（如 够大/够甜/够脆/够香/肉厚/肉多）；
- 【对比组】：普通款 vs 本品名（如 普通蓝莓 vs 特大果16mm+）；
- 【文案链】：物流/售后短词 + 产品名（用于末拍定版大字）；
- 【BGM】：**默认无需提供**——本技能自带一条 15s 卡点 BGM，spec 里 `trim_audio` 的 audio 源固定写 `skill:custom-fruit-hook-workflow/bgm/fruit-hook-bgm.m4a`。用户另给 BGM（`/media/xxx` 或 https）时把这几处源地址换成用户那条。
- 缺省时：用 search_products 选应季品，从属性/好评关键词提炼视觉锤/对比组/文案链。

## 固定结构骨架（15s 竖屏 9:16 · 5 拍 × 3s，严格卡重拍）
| 拍 | 时长 | 段落 | 画面（gen_image）| 动作（gen_video，小幅运镜）|
|---|---|---|---|---|
| 1 | 0-3s | 视觉锤钩子 | 【商品】微距居中、纯色深背景、上方白色粗体大字【视觉锤】铺屏 | 极缓 push-in，大字已在图上不动 |
| 2 | 3-6s | 大小对比 | 纯色深背景左右对称：小个普通款 vs 本品，弹出对比文字 | 镜头静止，轻微呼吸感 |
| 3 | 6-9s | 微距食欲 | 极度微距表面质感（果霜/绒毛/果肉/切开爆汁），侧逆光 | 极缓推近或沿表面平移，一拍一运镜 |
| 4 | 9-12s | 模特种草 | 年轻女模特（AI，无真人脸）自然光下持【商品】展示/递向镜头 | 手部把商品自然递近镜头，轻微前倾 |
| 5 | 12-15s | 信任定版 | 【商品】居中 + 白色粗体大字【物流/售后词】与【产品名】定版 | 缓慢后拉定版，收尾 |

- 机位：一拍一运镜，动作慢、幅度小；商品全程真实出镜不被遮挡、不做大角度转身。
- 节奏：BGM 切 0-3/3-6/6-9/9-12/12-15 五段连续音驱，拼接后整曲连续、卡点对齐。
- **画面文字放 gen_image**（图像模型渲染大字），gen_video 只写运镜、不再复述文字。

## 逐拍两段 prompt 组织方式（均用英文；商品处以 @product 首帧为唯一依据、不复述外观）
**gen_image（画面/构图/光影/大字）**：
- 拍1：`【product】in extreme macro close-up, centered on a deep solid dark background, commercial food photography, side-backlight, high-appetite texture; large bold white sans-serif Chinese text 【视觉锤】centered filling the upper screen. Vertical 9:16, no other text.`（reference=@product）
- 拍2：`Deep solid dark background, symmetrical left-right comparison: a small ordinary 【对比-普通款】on the left vs the larger 【product】on the right; bold white comparison labels. Studio product photography. Vertical 9:16.`（reference=@product）
- 拍3：`Ultra macro of the 【product】surface/flesh — frost/fuzz/juicy cross-section, glossy highlights, side-backlight, mouth-watering detail. Deep background. Vertical 9:16, no text.`（reference=@product）
- 拍4：`A young female model (AI-generated, no real face) in soft natural light holding the 【product】toward the camera, fresh lifestyle look, medium shot. Vertical 9:16, no text.`（reference=@product）
- 拍5：`【product】centered on clean background, large bold white sans-serif Chinese text 【物流/售后词】and 【产品名】as the closing endcard. Vertical 9:16.`（reference=@product）

**gen_video（只写运镜，1–3 句英文）**：见 spec 里 vid1–vid5 占位；一律「一拍一运镜、慢、幅度小」，商品不转身。tianmu-video 是 AI2V：每拍传 `audio=$segN` 驱动，**不写 generate_audio:true**。

## 固化的 workflow spec 骨架（占位 JSON）
```json
{
  "version": 1,
  "output": { "width": 720, "height": 1280, "fps": 30 },
  "nodes": [
    { "id": "seg1", "type": "trim_audio", "params": { "audio": "skill:custom-fruit-hook-workflow/bgm/fruit-hook-bgm.m4a", "start": 0, "duration": 3 } },
    { "id": "seg2", "type": "trim_audio", "params": { "audio": "skill:custom-fruit-hook-workflow/bgm/fruit-hook-bgm.m4a", "start": 3, "duration": 3 } },
    { "id": "seg3", "type": "trim_audio", "params": { "audio": "skill:custom-fruit-hook-workflow/bgm/fruit-hook-bgm.m4a", "start": 6, "duration": 3 } },
    { "id": "seg4", "type": "trim_audio", "params": { "audio": "skill:custom-fruit-hook-workflow/bgm/fruit-hook-bgm.m4a", "start": 9, "duration": 3 } },
    { "id": "seg5", "type": "trim_audio", "params": { "audio": "skill:custom-fruit-hook-workflow/bgm/fruit-hook-bgm.m4a", "start": 12, "duration": 3 } },
    { "id": "img1", "type": "gen_image", "params": { "prompt": "视觉锤钩子首帧（含大字【视觉锤】）", "reference": "@product" } },
    { "id": "img2", "type": "gen_image", "params": { "prompt": "大小对比首帧（含对比大字）", "reference": "@product" } },
    { "id": "img3", "type": "gen_image", "params": { "prompt": "微距食欲首帧", "reference": "@product" } },
    { "id": "img4", "type": "gen_image", "params": { "prompt": "模特种草首帧", "reference": "@product" } },
    { "id": "img5", "type": "gen_image", "params": { "prompt": "信任定版首帧（含【物流/售后词】【产品名】大字）", "reference": "@product" } },
    { "id": "vid1", "type": "gen_video", "params": { "prompt": "Static/slow push-in on the product, macro, no camera shake, text already baked in the frame stays still.", "first_frame": "$img1", "audio": "$seg1", "ratio": "9:16" } },
    { "id": "vid2", "type": "gen_video", "params": { "prompt": "Static fixed camera, subtle breathing motion only, the size comparison holds steady.", "first_frame": "$img2", "audio": "$seg2", "ratio": "9:16" } },
    { "id": "vid3", "type": "gen_video", "params": { "prompt": "Very slow push-in or gentle glide across the juicy macro surface, single move, no slow-motion gimmicks.", "first_frame": "$img3", "audio": "$seg3", "ratio": "9:16" } },
    { "id": "vid4", "type": "gen_video", "params": { "prompt": "The model gently brings the product closer toward the camera, slight lean-in, natural real-time pace.", "first_frame": "$img4", "audio": "$seg4", "ratio": "9:16" } },
    { "id": "vid5", "type": "gen_video", "params": { "prompt": "Slow dolly-out to the endcard, product centered, motion settles to a stop as the shot ends.", "first_frame": "$img5", "audio": "$seg5", "ratio": "9:16" } },
    { "id": "final", "type": "concat", "params": { "videos": ["$vid1", "$vid2", "$vid3", "$vid4", "$vid5"] } }
  ],
  "result": "$final"
}
```

## 依赖自查清单
1. 商品类各拍 gen_image 的 reference 用 @product 锁商品外观（果形/颜色/大小比例/表面质感不变）；
2. vidN 的 first_frame 引本拍 $imgN、audio 引本拍 $segN；
3. 末端 concat 按 1→5，result 指 $final；
4. 大字只在 gen_image 里出（视觉锤/对比/定版），gen_video 不复述文字；
5. 每拍 gen_video 都传 audio 音驱，不写 generate_audio:true。

## 执行流程
1. 拿【商品】与商品图，提炼视觉锤/对比组/文案链；
2. 填好逐拍表与两段 prompt，展示「怎么拆」给用户确认（编排确认门）；
3. 构造 spec（先连依赖再填 prompt）交 execute_workflow 一次跑完；
4. 呈现成片；改哪拍只重跑哪拍（见下）。

## 局部迭代技巧
- **首帧零成本复用**：只改运镜时用 media_edit thumbnail 从上一版 concat 抽帧作 first_frame，跳过 gen_image；
- **BGM 零成本复用**：trim_audio 的 audio 源可直接填上一版 concat 的 mp4 地址，自动取音轨切段；
- **reuse pin 节点**：重发同一 spec，未改动节点连 /media 地址放进 reuse；改动节点及其下游不要放；
- 大字渲染偶有偏差：简化措辞重试，或后期剪辑补字（画面结构不受影响）。

## 注意事项
- **不要 read 生成的图/视频去「看效果」**：画面对不对让用户看播放器里的成片，或直接问用户哪一拍不对。read 一张图会把整张图塞进上下文，而且**之后每一轮都要重发**。确实要模型看图时只读一张，且优先读缩略图。
- 商品一致性最高优先级：有首帧图时以图为唯一依据，不用文字重复描述商品外观；
- 一拍一运镜、慢、幅度小；商品不做大角度转身/旋转、全程不被遮挡；
- prompt 一律英文（大字用中文写在引号里让图像模型渲染）；
- 换商品批量出片时，只换 @product 与视觉锤/对比组/文案链占位，DAG 结构与依赖不动。
