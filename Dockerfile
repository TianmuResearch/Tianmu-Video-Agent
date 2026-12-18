# syntax=docker/dockerfile:1.7
#
# 天目 AIGC Agent 容器部署。多阶段：builder 装依赖+构建，runtime 精简运行。
#
#   docker build -t tianmu-video-agent .
#
# 运行（密钥/配置全走环境变量；租户数据走数据卷。media 是只读共享素材，已烤进镜像，不挂卷）：
#   docker run -d --name tianmu -p 127.0.0.1:8787:8787 \
#     --env-file .env \
#     -v tianmu-data:/app/data \
#     tianmu-video-agent
#
# 关键运行时依赖：ffmpeg（抽帧/抽音/拼接/混音）、chromium（render_html_video 无头录屏）、中文字体（HTML 渲染不豆腐块）。

# ---------- builder ----------
FROM node:22-bookworm AS builder
WORKDIR /app

# 先只拷贝清单，最大化利用层缓存
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/

# npm ci 在 workspace 根会装全部 workspaces（含 server/web）
RUN npm ci

# 拷贝源码并构建（server: tsc→dist；web: vite build→web/dist）
COPY . .
RUN npm run build

# 裁剪出生产依赖（去掉 devDeps，缩小体积）
RUN npm ci --omit=dev

# ---------- runtime ----------
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV CONTAINER_LISTEN=1 NODE_ENV=production \
    PORT=8787

# 运行时系统依赖：ffmpeg + chromium（供 puppeteer-core）+ 中文字体
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg \
      chromium \
      fonts-noto-cjk \
      fonts-noto-color-emoji \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# puppeteer-core 用系统 chromium（Debian 装到此路径）
ENV CHROME_PATH=/usr/bin/chromium

# 生产依赖（workspaces 已 hoist 到根 node_modules；已裁 devDeps）
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/server/package.json ./server/package.json
COPY --from=builder /app/web/package.json ./web/package.json

# 构建产物
COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/web/dist ./web/dist

# 运行必需的静态资源：内置体/技能/参考 + 共享素材（sfx/bgm，已被 .dockerignore 收窄）
#
# ⚠️ 这三个目录都是**按 REPO_ROOT 定位、运行时现读**的（见 server/src/paths.ts），
# 漏一个不会在构建期报错，只会在容器里表现成「技能库是空的」「内置体全没了」。
# 加新的这类目录时，记得同时在这里加一行。
#
# 修：原来写的是 `.pi/skills`——那个目录**根本不存在**（skillhub.ts 里明确说过刻意不叫
# 这个名字，因为 .pi/skills 是 pi 会自动发现的目录），真身是 `.pi/skillhub`。
# COPY 源不存在会直接让 build 失败，等于这个镜像一直构建不出来。
COPY --from=builder /app/.pi/agenthub ./.pi/agenthub
COPY --from=builder /app/.pi/skillhub ./.pi/skillhub
COPY --from=builder /app/.pi/references ./.pi/references
COPY --from=builder /app/media ./media

# 数据卷：仅租户运行时数据（会话/技能/media 按租户命名空间）。
# /app/media 是烤进镜像的只读共享素材(sfx/bgm)，不挂卷（否则会被空卷遮蔽）。
VOLUME ["/app/data"]

EXPOSE 8787

# 健康检查（/api/health 无需鉴权）
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/dist/index.js"]
