# tianmu-video Prompt 指南（要点 + 本项目适配）

后端为 **tianmu-video** 时按本文件写。分两部分：**A. 本项目适配（先看）** 是我们 image-first / compose 流程的用法约定；**B. Prompting Guide 要点**取自公开 Prompting Guide <https://docs.ltx.io/api-documentation/implementation-guides/prompting-guide>（术语、要素、写法用原文英文；完整全文与示例见该链接）。

> **prompt 一律用英文写**（首帧图 prompt 与视频 prompt 都是）。这类视频模型的训练与文档都是英文，中文描述更易跑偏；本文件是指南，产出的 prompt 用英文叙述。

---

# A. 本项目适配（decompose-script-to-workflow 里怎么用）

> 本文件写的是「每拍两段 prompt 怎么分」；在 workflow spec 里，A 段对应 `gen_image` 节点的 `prompt`、B 段对应 `gen_video` 节点的 `prompt`。**两段 prompt 都用英文。**

## 默认工作流：先出首帧图，再图生视频（务必）
这个模型**对文字/描述太字面**，靠视频 prompt "描述画面" 易跑偏或糊。所以**每拍一律**：先 `gen_image` 出**首帧图**锁死画面 → 再 `gen_video` 走**图生视频**（`first_frame` 引用该图节点）。画面质量交给更强的图像模型，视频模型只做"让静图动起来"。

## 6 要素 → 拆到我们的两段 prompt
- **首帧图 prompt（`generate_image`）** ← 要素 ①Shot + ②Scene + ④Character（静态画面/构图/光影/色调/质感/主体外观）。**卖点大字/字幕/文字放这里**让图像模型渲染（视频模型只动这张图、文字原样保留）。
- **视频 prompt（`generate_video`，图生视频）** ← 要素 ③Action + ⑤Camera Movement + ⑥Audio。**不复述首帧已定的画面/主体**，只讲怎么动、镜头怎么走、配什么声；用**现在时英文**；画面已锁故**1–3 句**即可（指南 4–8 句是针对纯文生）。

## 工作流里的音频约定（tianmu-video = AI2V）
tianmu-video **默认 AI2V（音频 + 首帧驱动出片）**：每拍 `gen_video` 都要传一条 `audio` 来驱动，**不让它自己生成音频**（不写 `generate_audio: true`）。
- **有口播**：`audio` 引用该拍 `tts` 节点（`audio: $ttsN`）；口型/动作跟随人声。末端 `assemble` 逐拍 `{video}`，该拍 `voice` 留空（音驱已含人声，避免叠两遍）。
- **无口播**：`audio` 引用 BGM 段——用 `trim_audio` 把 BGM 按拍切成连续段，各拍 `audio` 引对应 `$segN`；末端 `concat` 拼回连续 BGM、卡点对齐。
- 时长按传入音频自动推导（最短 2s），不必显式给 `duration`。

---

# B. Prompting Guide — key points (English)

> Source: <https://docs.ltx.io/api-documentation/implementation-guides/prompting-guide>. Write all prompts in English. A good prompt tells one complete story that flows naturally from start to finish and covers every element the model needs. See the source URL for the full guide and the worked sample prompts.

## Key elements (cover in order)
1. **Establish the Shot** — cinematography terms that match the genre; give a shot type / category to set the visual style.
2. **Set the Scene** — lighting, color palette, surface textures, atmosphere; this fixes mood and tone.
3. **Describe the Action** — write the core action as one natural sequence flowing from start to finish.
4. **Define the Character(s)** — age, hair, clothing, distinguishing features; convey emotion through visible physical cues, not abstract labels.
5. **Identify Camera Movement** — how and when the camera moves; describing what the subject looks like after the move helps the model complete the motion.
6. **Describe the Audio** — ambient sound, music, speech, singing. Put spoken lines in quotes; note language/accent when relevant.

## For best results
- Write as a single flowing paragraph.
- Use present-tense verbs for action and motion.
- Match the amount of detail to the shot scale (close-ups need more detail than wide shots).
- Describe camera motion relative to the subject.
- Aim for 4–8 descriptive sentences.
- Iterate freely — built for fast experimentation.

## What works well
Cinematic composition (wide/medium/close, deliberate lighting, shallow depth of field, natural motion); emotional single-subject moments (gestures, facial detail); atmosphere & environment (fog, haze, golden-hour light, rain, reflections); clear camera language (e.g. "slow dolly in", "handheld tracking"); stylized aesthetics (painterly, noir, film, fashion, pixel); light & mood control (backlight, rim light, flickering light); voice (characters speaking and singing in multiple languages).

## What to avoid
- **Internal emotional states** — use visible cues, not labels like "sad" / "confused".
- **Text & logos** — readable text is not currently reliable.
- **Complex physics / fluids** — crushing, splashing, spraying, bursting, shattering, chaotic liquid motion look fake on tianmu-video. Rhythmic motion (dancing, walking) is fine.
- **Scene overload** — too many characters/actions reduces clarity.
- **Conflicting lighting** — inconsistent light logic confuses the model.
- **Overly complex prompts** — build up complexity gradually.

## LipDub (voice replacement, video-to-video)
LipDub replaces the dialogue in an existing video (re-dub in another language or change the lines): you provide a **source video** + a prompt of what the speaker should say. Template: `[Speaker] is speaking [Language/Accent], saying: "[Dialogue]"`. Give the full dialogue in the target language's native script, single speaker, and keep duration close to the original.
（注：本项目 compose 走文/图生视频，**不用 LipDub**；此节仅存档。）

## Additional helpful terms (glossary — examples, not exhaustive)

### Categories
- **Animation**: Stop-motion / 2D · 3D animation / Claymation / Hand-drawn
- **Stylized**: Comic book / Cyberpunk / 8-bit pixel / Surreal / Minimalist / Painterly / Illustrated
- **Cinematic**: Period drama / Film noir / Fantasy / Epic space opera / Thriller / Modern romance / Experimental film / Arthouse / Documentary

### Visual Details
- **Lighting**: Flickering candles / Neon glow / Natural sunlight / Dramatic shadows
- **Textures**: Rough stone / Smooth metal / Worn fabric / Glossy surfaces
- **Color Palette**: Vibrant / Muted / Monochromatic / High contrast
- **Atmosphere**: Fog / Rain / Dust / Smoke / Particles

### Sound and Voice
- **Ambient Settings**: Coffeeshop noise / Wind and rain / Forest ambience with birds
- **Dialogue Style**: Energetic announcer / Resonant voice with gravitas / Distorted radio-style / Robotic monotone / Childlike curiosity
- **Volume**: Whisper / Mutter / Shout / Scream

### Technical Style Markers
- **Camera Language**: Follows / Tracks / Pans across / Circles around / Tilts upward / Pushes in · pulls back / Overhead view / Handheld movement / Over-the-shoulder / Wide establishing shot / Static frame
- **Film Characteristics**: Film grain / Lens flares / Pixelated edges / Jittery stop-motion
- **Scale Indicators**: Expansive / Epic / Intimate / Claustrophobic
- **Pacing & Temporal Effects**: Slow motion / Time-lapse / Rapid cuts / Lingering shot / Continuous shot / Freeze-frame / Fade-in · fade-out / Seamless transition / Sudden stop
- **Visual Effects**: Particle systems / Motion blur / Depth of field

> API 参数 `camera_motion` 枚举（与上面的自然语言镜头词并存）：`dolly_in` / `dolly_out` / `dolly_left` / `dolly_right` / `jib_up` / `jib_down` / `static` / `focus_shift`。

## Sample prompts
官方完整示例见 <https://docs.ltx.io/api-documentation/implementation-guides/prompting-guide>（新闻直播、喜剧短片等）。共同结构：**single flowing paragraph、present tense、dialogue in quotes**，按上面 6 要素顺序展开。

---

> 使用顺序：写每拍时，**先读 A** 定"首帧图 / 视频 prompt 两段怎么分"，**再按 B 的 6 要素与术语表**用**英文**充实内容；成片走 execute_workflow 的 assemble/concat 组装。
