# WorldSim: analyze が作った Playwright の spec を、世界のネットワークの中から Pleiad に向けて走らせる。
# Workstation と同じ版の Playwright（ブラウザー入り）。ビルドのときだけ外から @playwright/test を取る。
FROM mcr.microsoft.com/playwright:v1.65.1-noble
WORKDIR /opt/specs
RUN npm init -y >/dev/null && npm install --no-audit --no-fund @playwright/test@1.65.1
COPY specrunner.config.mjs /opt/specs/playwright.config.mjs
ENV LANG=ja_JP.UTF-8 TZ=Asia/Tokyo PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
CMD ["npx", "playwright", "test"]
