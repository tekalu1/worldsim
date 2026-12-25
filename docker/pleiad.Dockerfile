# WorldSim 用の Pleiad（対象アプリ）。審査モードではなく、普通の Pleiad を fake バックエンドで動かす。
# ビルドの文脈は `git archive <ref>` を .cache/pleiad-<sha>/ に展開したフォルダー（取り出すものは src/infra/infra.ts の PLEIAD_PATHS）。

# 画面のビルドが要る版（package.json に build:web がある）は、ここで web/generated/ を作る。要らない古い版は、そのまま次の段へ渡す。
# 開発用の依存はこの段だけに入る。
FROM node:22-alpine AS web
WORKDIR /app
COPY . .
RUN if node -e "process.exit(require('./package.json').scripts['build:web'] ? 0 : 1)"; then npm ci --ignore-scripts && npm run build:web; fi

FROM node:22-alpine

WORKDIR /app

# 実行に要る依存だけ（devDependencies・任意の依存・インストール時のスクリプトは入れない）
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts && npm cache clean --force

COPY --from=web /app/core ./core
COPY --from=web /app/web ./web
COPY --from=web /app/assets ./assets
COPY --from=web /app/skills ./skills

RUN mkdir -p /data && chown node:node /data
USER node

# 待ち受けは compose が内部ネットワークの中だけに閉じる。ここでは 0.0.0.0（コンテナの中）
ENV AGENT_HOST_BACKENDS=fake \
    AGENT_HOST_LOCALE=ja \
    AGENT_HOST_DATA=/data \
    AGENT_HOST_PORT=7420 \
    AGENT_HOST_BIND=0.0.0.0 \
    AGENT_HOST_WORKTREES=off \
    AGENT_HOST_ANTHROPIC_API=off \
    AGENT_HOST_ROUTING_USAGE=off \
    NODE_ENV=production

VOLUME ["/data"]

CMD ["node", "core/server.mjs"]
