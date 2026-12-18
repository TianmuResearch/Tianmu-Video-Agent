# Tianmu Video Agent

English · [简体中文](README.zh-CN.md)

[Technical Report](https://arxiv.org/abs/2612.10308) · [Hugging Face](https://huggingface.co/TianmuResearch/Tianmu-Video-LTX-2-5)

Turn a product photo and a brief into a short, shoppable video. Plan shots in a conversation, inspect the first frame, then generate the whole video or build it one shot at a time. The agent can also analyze a reference video and reuse unaffected shots when you request an edit. The production strategies are described in [section 3 of the Tianmu-Video technical report](https://arxiv.org/html/2612.10308v1#S3).

## Demos

| Single-pass generation | Multi-shot assembly |
| :---: | :---: |
| <video controls width="480" src="https://github.com/user-attachments/assets/8abd1a4a-249d-4b60-91b7-587b17f4c0e9"></video> | <video controls width="480" src="https://github.com/user-attachments/assets/e7006937-e453-42f7-90f8-ebf7e43d68bf"></video> |
| [View MP4](docs/assets/style-direct-45s.mp4) · 0:45 | [View MP4](docs/assets/style-multi-45s.mp4) · 0:45 |

## Quick start

Install Node.js 22.19 or later, npm, FFmpeg and ffprobe. To record HTML animation, also install Chrome or Chromium and set `CHROME_PATH` to its executable.

```sh
npm ci
cp .env.example .env
npm run build
npm start
```

Open <http://127.0.0.1:8787>. English is the default. Choose **中文** in the header to switch languages. The interface remembers your choice in this browser. You can request a different language for captions and narration in your brief.

**Try the pipeline without credentials.** Run `npm run demo`. It uses a bundled lamp illustration, FFmpeg and the workflow engine to assemble a short vertical video. The command prints the output path.

**Generate with a model.** Configure a chat model and a video backend separately. For example, set `OPENROUTER_API_KEY` for the chat model in your local `.env` file. To use LTX for video, set `LTX_API_KEY`, then open **Agent settings → Video backend**, select **LTX** and save. Supply a first-frame image or configure an image provider if your script generates its own frames. For a self-hosted OpenAI-compatible chat model, set `LOCAL_MODEL_BASE_URL`, `LOCAL_MODEL_IDS` and `AGENT_MODEL=local/<model-id>`.

## Make a video

1. Upload a product image, or use **Choose product** with a catalog configured via `PRODUCT_CATALOG_FILE`. A catalog is a JSON array of records with string fields `itemId` and `title`. Optional fields include `images`, `mainImage`, `price` and `attrs`.
2. Open **Script library** to choose a format, or describe the brief and let the agent suggest a script for the current backend.
3. Confirm the shots, dialogue and first frame. Watch workflow progress in the conversation and review the finished video in the workspace.

| Built-in script | Format |
|---|---|
| One Staple, Three Looks | A narrated lookbook, generated in one call |
| Style After 30 — Street to Runway | A casual street scene cuts to a runway reveal, generated in one call from a model photo |
| Elevator Outfit Changes — Native | Five looks in a locked elevator doorway, cut on the beat |
| Elevator Outfit Changes — Shot by Shot | Five linked first frames and five music-driven clips, assembled in order |
| Fresh Produce in Five Shots | A headline, size comparison, macro texture shot, presenter and end card |

The script library offers [English previews](.pi/references/scripts) and [Chinese originals](.pi/skillhub) under the same script IDs. In either interface language, the agent runs the original Chinese skill instructions. You can inspect them in Skills & Tools and use a distillation skill to save a successful production as a new script.

## Generation backends

Native multi-shot production uses `generate_video` with a product frame, timing, aspect ratio and any audio or indexed references supported by the backend. For shot-by-shot production, `execute_workflow` connects image, video, speech and editing nodes. Supply earlier node outputs in `reuse` to rerun only the changed part of a workflow.

Video adapters include self-hosted Tianmu, LTX, OpenRouter, Seedance and Vidu-compatible services. Set `TIANMU_MEDIA_GEN_URL` and `TIANMU_MEDIA_GEN_MODEL` for a Tianmu deployment. For shared storage, configure `TIANMU_REMOTE_MEDIA_ROOT` and `TIANMU_LOCAL_MEDIA_ROOT`. A Vidu-compatible deployment requires a base URL, model and credentials. Speech can use Moss or a compatible self-hosted endpoint. The bundled music and sound effects are synthetic.

This repository contains the agent and its production tools. The H3, LTX, planner and judge checkpoints used in the report, its training data and hosted services are separate dependencies.

## Development and verification

```sh
npm run dev
npm -w server run test:workflow
npm -w server run test:skillhub
npm -w server run test:toolhub
npm -w web run test:directives
```

The server binds to the loopback interface by default for local use. See the [streaming protocol](docs/streaming-protocol.md) for chat and replay internals. For command-line workflows, run `npm -w server run cli -- --help`.

## Run in Docker

```sh
docker build -t tianmu-video-agent .
docker run --rm -p 127.0.0.1:8787:8787 --env-file .env -v tianmu-data:/app/data tianmu-video-agent
```

## License

Tianmu Video Agent is licensed under the [Apache License, Version 2.0](LICENSE).
