# TianMu-Video-Agent

[English](README.md) · 简体中文

[Technical Report](https://arxiv.org/abs/2612.10308) · [Hugging Face](https://huggingface.co/TianmuResearch/Tianmu-Video-LTX-2-5)

面向电商短视频制作的多轮 Agent。前端提供聊天、商品图和参考视频上传、可编辑智能体、剧本库、工作流进度和成片预览。服务端使用 pi Agent SDK 编排技能、模型和媒体工具。[TianMu-Video 技术报告，第 3 节](https://arxiv.org/html/2612.10308v1#S3)

## 操作演示

| 一次直出 | 分镜合成 |
| :---: | :---: |
| <video controls width="480" src="https://github.com/user-attachments/assets/8abd1a4a-249d-4b60-91b7-587b17f4c0e9"></video> | <video controls width="480" src="https://github.com/user-attachments/assets/e7006937-e453-42f7-90f8-ebf7e43d68bf"></video> |
| [查看原片](docs/assets/style-direct-45s.mp4) · 0:45 | [查看原片](docs/assets/style-multi-45s.mp4) · 0:45 |

## 安装与启动

需要 Node.js 22.19 或以上、npm、FFmpeg 和 ffprobe。HTML 动画录制还需要 Chrome 或 Chromium，可用 `CHROME_PATH` 指定可执行文件。

```sh
npm ci
cp .env.example .env
npm run build
npm start
```

打开 <http://127.0.0.1:8787>。界面首次使用英文，可在顶栏切换为中文。在 `.env` 中为 `AGENT_MODEL` 配置对应的模型凭据后即可对话。使用 OpenAI 兼容的本地导演模型时，设置 `LOCAL_MODEL_BASE_URL`、`LOCAL_MODEL_IDS` 并将 `AGENT_MODEL` 设为 `local/<模型名>`。服务默认绑定回环地址，适用于本地使用。开发模式用 `npm run dev`。

## 视频制作

- **原生多镜头**。通过 `video-generation` 组织镜头叙事并调用一次 `generate_video`。可传商品首帧、时长、画幅、种子，以及后端支持的音频和带帧索引的参考图。
- **图辅逐镜**。`decompose-script-to-workflow` 将确认后的脚本组织为 DAG。用 `gen_image` 以商品参考图准备各镜首帧，`gen_video` 动画化，按需加入 `tts`、`trim_audio`、`concat` 或 `assemble`。修改局部时，用 `reuse` 指定未受改动影响的节点。
- **技能和剧本**。两种界面语言下，技能面板和 Agent 执行都使用 [.pi/skillhub](.pi/skillhub) 中的中文原文。剧本库提供[英文预览](.pi/references/scripts)，支持中英切换。内置剧本包括基础款一衣多穿、30岁显贵觉醒·街头反差变装（单次直出）、电梯换装单次版、电梯换装分步版和水果五镜头分步版，可搜索并手动指定。自动推荐按当前视频后端匹配。技能可按工作区装卸。自建技能写入本地数据目录。
- **参考与反馈**。上传参考视频后可分析关键帧与音轨；在对话中确认首帧、检查成片、要求修改。工具调用、工作流事件、生成记录与会话可在本地追踪。图像判断、生成质量和可用的多模态能力取决于实际配置的模型。
- **商品输入**。直接上传商品图，或用 `PRODUCT_CATALOG_FILE` 接自己的本地 JSON 目录。每行记录包含字符串 `itemId` 和 `title`；可附 `images`、`mainImage`、`price`、`attrs` 等字段。文件顶层是数组。

## 视频后端

原始视频适配器支持 TianMu 音驱与多参考帧、LTX、OpenRouter、Seedance 和 Vidu。选择后端时同时检查对应的模型与凭据。自部署 TianMu 入口需显式设置 `TIANMU_MEDIA_GEN_URL` 和模型名，服务返回视频数据或可下载 URL；使用共享盘时可用 `TIANMU_REMOTE_MEDIA_ROOT` 和 `TIANMU_LOCAL_MEDIA_ROOT` 映射挂载目录。Vidu 兼容部署需配置 `TIANMU_VIDU_BASE_URL`、`TIANMU_VIDU_MODEL` 和密钥。语音可用 Moss 开放服务或自部署端点。示范音效与节拍为合成替代素材。

本仓提供 Agent 和工具实现。报告所用的 H3、LTX、Planner 和 Judge 专用检查点、训练数据及线上服务需单独获得。仓内的参考视频分析工具用于拆解创作素材。

## 验证和示例

```sh
npm run demo
npm -w server run test:workflow
npm -w server run test:skillhub
npm -w server run test:toolhub
npm -w web run test:directives
```

离线示例使用原创台灯插画和本地 FFmpeg 生成镜头，再经原工作流引擎拼接，打印成片路径。工作流自检还会复用先前节点，验证只重新运行下游组装。配置好服务后，可用 `npm -w server run cli -- --help` 查看命令，或者在聊天窗口提交简报并确认生成。

## 容器

```sh
docker build -t tianmu-video-agent .
docker run --rm -p 127.0.0.1:8787:8787 --env-file .env -v tianmu-data:/app/data tianmu-video-agent
```

对话流与重连机制见[流式输出协议](docs/streaming-protocol.zh-CN.md)。

## 许可证

TianMu Video Agent 采用 [Apache License 2.0](LICENSE)。
