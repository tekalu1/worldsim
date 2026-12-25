# WorldSim 用の Pleiad（対象アプリ）。審査モードではなく、普通の Pleiad を fake バックエンドで動かす。
# ビルドの文脈は `git archive <ref>` を .cache/pleiad-<sha>/ に展開したフォルダー。
FROM node:22-alpine

WORKDIR /app

# 実行に要る依存だけ（devDependencies・任意の依存・インストール時のスクリプトは入れない）
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts && npm cache clean --force

COPY core ./core
COPY web ./web
COPY assets ./assets
COPY skills ./skills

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
