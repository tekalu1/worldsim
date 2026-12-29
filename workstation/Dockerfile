# WorldSim Workstation: Playwright Chromium + 小さな RPC エージェント。
# 制御は `docker exec -i <container> node /opt/ws/agent.mjs`（標準入出力の JSON Lines）。ポートは開けない。
FROM node:22-alpine AS clock
RUN apk add --no-cache gcc musl-dev
COPY clock.c /
RUN gcc -O2 -shared -fPIC -nostdlib -o /clock.so /clock.c

FROM mcr.microsoft.com/playwright:v1.65.1-noble

WORKDIR /opt/ws
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY --from=clock /clock.so /opt/ws/
COPY agent.mjs picker.mjs refs.mjs screen.mjs ./

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    LANG=ja_JP.UTF-8 \
    TZ=Asia/Tokyo

# 共有フォルダー（名前付きボリュームの mount 先）。初期は pwuser が書ける形にしておく。
RUN mkdir -p /mnt/shared && chown pwuser:pwuser /mnt/shared
USER pwuser
WORKDIR /home/pwuser
CMD ["sleep", "infinity"]
