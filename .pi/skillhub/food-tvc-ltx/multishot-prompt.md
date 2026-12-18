# 多镜头 prompt 怎么写（LTX 2.5 官方 Multi-Shot 实践 + 食品适配）

一个 `gen_video` 节点里要切 2–4 刀时按这份写。来源是 LTX 官方 Prompting Guide 的
Multi-Shot Prompts 一节，下面把它的硬性写法要求原样保留，并补上食品 TVC 的适配。

## ⚠️ 写成一段按时间推进的散文，不要写成分镜表

官方原话：**Do not use a shot list, numbered beats, or screenplay sluglines unless you also
name the cut in prose.** 「Write the full scene as one chronological paragraph.」

```
❌ ①（1.2s）微距推近辣椒油 → 硬切 ②（2s）油淋到米饭上 → 动作匹配切 ③（1.8s）拉远到成菜
✅ A macro shot holds on the surface of the chili oil as it catches the light. A hard cut
   transitions to a close-up of the same jar from the opening, now tilting as the oil runs
   down onto white rice; the sizzle continues across the cut. The view then pulls back to a
   medium shot of the finished bowl, steam rising, the ambient kitchen hum settling underneath.
```

⚠️ **这条是我们改过一次的**：本技能最初写的是 `①…②…③…` 带秒数的分镜表格式，
正是官方点名不要的写法——它把 prompt 变成给人看的排期表，而模型要的是一条连续的叙述。
秒数也别硬写：`duration` 已经定了总长，刀与刀的配比靠叙述的详略和动作量自然分配。

## 单镜头 vs 多镜头，四件事不一样

| | 单镜头 | 多镜头 |
|---|---|---|
| 相机 | 一个连续长镜 | **每刀之后重新给取景** |
| 转场 | 只有运镜（推、摇、移） | **要用散文点名这个剪辑**：hard cut / match cut / dissolve |
| 连续性 | 同一空间、同一主体贯穿 | **主体再出现时要重新指认**，并说清什么跨刀延续 |
| 音频 | 一条连续声场 | **每刀都要说音频是延续还是变了** |

## 每一刀都要写到的四件事

1. **点名转场**（用自然语言，不是符号）
   `A hard cut transitions to…` · `The view cuts to a close-up of…` ·
   `A match cut connects…` · `The image dissolves into…`
2. **重新立住这一刀**：景别、机位角度、画面里有谁/有什么，光线变了也要说。
3. **保持身份一致**：复用同一组视觉标识指代反复出现的人或物
   （官方例：`the woman in the red coat, earlier at the table, now…`）。
4. **交代音频连续性**：`the sizzle continues across the cut` ·
   `the crunch drops out; only the ambient hum remains`。

## 食品场景下，第 3 条就是商品保真

官方那条「keep identity consistent」在我们这儿正好承担**商品一致性**（本技能最高优先级）：

- 商品跨刀再出现时，用**指代**把它绑回开场那一件：
  `the same jar from the opening shot, now…` / `the bag seen earlier, now torn open…`
- **但指代里不要塞外观形容词**（颜色、字样、包装图案、形状）。那些交给首帧图，
  写进 prompt 就是跟图打架（「弃图从文」，见 SKILL.md 约束 ②）。
  ```
  ✅ the same bottle from the opening shot, now tilted over the wok
  ❌ the red-labeled 500ml glass bottle with gold lettering, now tilted over the wok
  ```
- 官方还有一条对我们特别要紧：**avoid conflicting geography or unexplained costume changes
  between cuts**。食品版是：别让台面材质、背景色、餐具、光线方向在两刀之间无故变掉——
  那会让人以为换了个场景甚至换了个商品。真要跳时空就在散文里说明。

## 其余要点

- **一次生成 2–4 刀**。更多刀就要求每刀更短更清楚，得不偿失。
  本技能默认 **5 秒 3 刀**（≈1.67 秒/刀）——已经偏紧了，所以三刀别平均切：
  钩子那刀最短、动作那刀留足。**配比靠叙述的详略体现，不要在 prompt 里写秒数。**
- **每刀给一个明确职责**：establish → detail → reaction，或 wide → medium → close-up。
  食品常用：结果先撞脸 → 动作证据 → 成品定格。
- **时间推进要写出来**：`Initially…` · `A moment later…` · `Simultaneously…`。
- 单镜头那套规则照旧适用：**现在时**、用可见线索代替情绪标签、
  具体的相机语言（`slow dolly in` 而不是「有电影感」）。
- **用英文写** `gen_video` 的 prompt。官方 Prompting Guide 要求英文；
  中文也可以使用；多镜头依赖精确措辞（点名剪辑、指代复述、音频延续），
  英文更稳。**花字仍然是中文，且写在 `gen_image` 里**（LTX 渲不稳中文）。

## 一条食品版完整示例（3 刀：结果 → 动作 → 定格）

> A macro shot holds on a bowl of white rice, steam drifting upward in warm side light,
> the jar of chili oil resting just behind it in soft focus. The room is quiet except for
> the faint hiss of steam. A moment later, a hard cut transitions to a tight close-up as a
> spoon lifts from the same jar seen in the opening and tilts; the oil runs down over the
> rice and spreads outward, grains glistening as the color deepens. The hiss gives way to a
> low, wet pour. A match cut on the spreading oil connects to a medium shot of the finished
> bowl set on the table, the same jar now standing beside it, steam still rising as the
> surface settles; the pour fades out and only the ambient kitchen hum remains.

对照检查：三刀都点名了转场（hard cut / match cut）、都重新给了景别（macro → tight
close-up → medium）、商品用 `the same jar seen in the opening` 绑回去且没写外观、
每刀都交代了音频（hiss → wet pour → ambient hum）、时间推进用了 `A moment later`。
