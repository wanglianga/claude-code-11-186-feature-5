# 寄存站（React+TS+Vite 前端 / Node+TS 后端 / PostgreSQL / Redis）一键镜像
# 多阶段构建：构建期编译前后端，运行期只保留生产依赖与 dist。

FROM node:22-alpine AS build
WORKDIR /app
ARG NPM_REGISTRY=https://registry.npmmirror.com
RUN npm config set registry ${NPM_REGISTRY}

COPY package.json package-lock.json ./
# 若 lock 与 package.json 不一致则回退到 install，保证可重建
RUN npm ci || npm install

COPY tsconfig.server.json tsconfig.web.json vite.config.ts ./
COPY scripts ./scripts
COPY server ./server
COPY web ./web
# build:web 会先运行 scripts/gen-voice-audio.mjs 生成四类语音样本到 web/public/voice/audio
RUN npm run build

# ---------- 运行阶段 ----------
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    ADMIN_TOKEN=luggage-local-admin \
    DATABASE_URL=postgres://ccdev:ccdev@db:5432/ccdev \
    REDIS_URL=redis://redis:6379/0

RUN apk add --no-cache wget tzdata && \
    cp /usr/share/zoneinfo/Asia/Shanghai /etc/localtime && \
    echo "Asia/Shanghai" > /etc/timezone

ARG NPM_REGISTRY=https://registry.npmmirror.com
RUN npm config set registry ${NPM_REGISTRY}
COPY package.json package-lock.json ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY --from=build /app/dist ./dist
# 健康检查：服务启动后自动迁移并种子化
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=12 \
  CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1

EXPOSE 8080
CMD ["node", "dist/server/main.js"]
