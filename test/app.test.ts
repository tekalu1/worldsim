// アプリの載せ口（kind: app）。compose のファイルの取り込みと上書き、生成する compose の形、危ない指定・使えない変化を立てる前に断ること。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { parse, stringify } from "yaml";
import { loadWorld, parseScenario, parseWorld, resolveWorld, ValidationError } from "../src/load.ts";
import { generateCompose } from "../src/infra/compose.ts";
import { coverImageVolumes, imageTag } from "../src/infra/infra.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

/** アプリのフォルダー（compose と、その脇のファイル）を作る。 */
function folder(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-app-"));
  roots.push(dir);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

const world = (app: object, name = "tracker") => ({
  name: "t",
  infrastructure: {
    services: {
      [name]: { kind: "app", ...app },
      mailpit: { kind: "mailpit" },
      shared: { kind: "shared_folder", files: [] },
    },
    workstations: { "ws-a": { location: "room", mail: "a@example.test" } },
  },
  actors: [{ id: "aoki", name: "青木", role: "担当", goal: "g", tool_proficiency: { browser: "mid", files: "mid", mail: "mid" }, workstation: "ws-a" }],
  topology: { locations: [{ id: "room", name: "部屋" }] },
});

const resolve = (dir: string, app: object) => {
  const w = parseWorld(world(app));
  return resolveWorld(w, dir, () => "abc123");
};

const composeOf = (dir: string, app: object, version?: string) => {
  const rw = resolve(dir, app);
  const spec = rw.resolved.apps.tracker;
  const containers = version ? spec.versions[version].containers : spec.containers;
  const images = Object.fromEntries(Object.entries(containers).map(([n, c]) => [n, imageTag("tracker", n, c)]));
  return generateCompose({ rw, runId: "r1", apps: { tracker: { web: spec.web.container, containers, images } }, workstationImage: "ws:test", seedDir: "/x/seed" });
};

/** 公開のアプリの配り方によくある形の compose。 */
const COMPOSE = `
version: "3"
services:
  web:
    image: example/tracker:1.0
    restart: always
    ports: ["3000:3000"]
    environment:
      DB_HOST: db
      DB_PASSWORD: \${DB_PASSWORD:-secret}
      NOTE: "価格は $$100"
    env_file: app.env
    depends_on:
      db:
        condition: service_healthy
    volumes:
      - files:/app/files
      - ./config.yml:/app/config.yml:ro
  db:
    image: postgres:17-alpine
    environment:
      - POSTGRES_PASSWORD=\${DB_PASSWORD:-secret}
    volumes:
      - dbdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD", "pg_isready"]
  adminer:
    image: adminer
    profiles: [debug]
volumes:
  files:
  dbdata: {}
`;

describe("compose のファイルを取り込む", () => {
  const files = { "compose.yaml": COMPOSE, "app.env": "SMTP_HOST=mail\n# コメント\nSMTP_PORT='25'\n", "config.yml": "a: 1\n", "v2/Dockerfile": "FROM scratch\n" };
  const app = {
    compose: "compose.yaml",
    web: { container: "web", port: 3000, ready: { path: "/login" } },
    containers: { web: { environment: { SMTP_HOST: "mailpit", SMTP_PORT: "1025" } } },
    versions: { v2: { containers: { web: { build: "./v2", environment: { FEATURE: "new" } } } } },
  };

  test("ホストのポートは使わず、中のコンテナは別の内部ネットワークに置き、メールは中からも届く", () => {
    const dir = folder(files);
    const { compose, yaml } = composeOf(dir, app);
    for (const s of Object.values<any>(compose.services)) assert.ok(!("ports" in s));
    assert.deepEqual(compose.networks, { world: { internal: true }, "app-tracker": { internal: true } });
    const web = compose.services.tracker;
    const db = compose.services["tracker-db"];
    assert.deepEqual(web.networks, { world: {}, "app-tracker": { aliases: ["web"] } });
    assert.deepEqual(db.networks, { "app-tracker": { aliases: ["db"] } });
    assert.deepEqual(compose.services.mailpit.networks, ["world", "app-tracker"]);
    assert.ok(!compose.services.adminer && !compose.services["tracker-adminer"], "profiles の付いたものは立てない");
    assert.deepEqual(web.depends_on, { "tracker-db": { condition: "service_healthy" } });
    assert.equal(compose.services["ws-a"].depends_on.tracker.condition, "service_started");
    assert.equal(compose.services["ws-a"].environment.WS_TARGET_HOSTS, "tracker");
    // ボリュームはアプリごと。ファイルは読み取り専用の bind
    assert.deepEqual(web.volumes, ["tracker-files:/app/files", { type: "bind", source: `${dir.replace(/\\/g, "/")}/config.yml`, target: "/app/config.yml", read_only: true }]);
    assert.deepEqual(db.volumes, ["tracker-dbdata:/var/lib/postgresql/data"]);
    // 健康の確かめは立ち上がりの間だけ細かく、その後はほぼ止める
    assert.deepEqual(db.healthcheck, { test: ["CMD", "pg_isready"], start_interval: "2s", start_period: "900s", interval: "1h" });
    assert.equal(compose.services.mailpit.healthcheck.start_interval, "1s");
    assert.equal(compose.services.mailpit.healthcheck.interval, "1h");
    // 上書き・env_file・既定値・$ の扱い
    assert.equal(web.environment.SMTP_HOST, "mailpit");
    assert.equal(web.environment.SMTP_PORT, "1025");
    assert.equal(web.environment.DB_PASSWORD, "secret");
    assert.equal(web.environment.NOTE, "価格は $100");
    assert.equal(parse(yaml).services.tracker.environment.NOTE, "価格は $$100", "compose がホストの環境変数に置き換えないように");
    assert.equal(web.restart, "always");
    assert.match(resolve(dir, app).resolved.apps.tracker.notes.join("\n"), /ports は使わない/);
  });

  test("版は始めの版への上書き。ビルドに替えるとイメージの名前も変わる", () => {
    const dir = folder(files);
    const { compose } = composeOf(dir, app, "v2");
    assert.match(compose.services.tracker.image, /^worldsim\/app-tracker-web:[0-9a-f]{12}$/);
    assert.equal(compose.services.tracker.environment.FEATURE, "new");
    assert.equal(compose.services.tracker.environment.SMTP_HOST, "mailpit");
    assert.equal(compose.services["tracker-db"].image, "postgres:17-alpine");
  });

  test("値の無い ${…} はホストの環境変数から取らず、vars に書くよう求める", () => {
    const dir = folder({ "compose.yaml": "services:\n  web:\n    image: x\n    environment:\n      KEY: ${PATH}\n" });
    assert.throws(() => resolve(dir, { compose: "compose.yaml", web: { port: 80 } }), /\$\{PATH\} に値が無い。services の vars に書く/);
    const { compose } = composeOf(dir, { compose: "compose.yaml", vars: { PATH: "v" }, web: { port: 80 } });
    assert.equal(compose.services.tracker.environment.KEY, "v");
  });
});

describe("世界の外に届く指定は、立てる前に断る", () => {
  const outside = folder({ "secret.txt": "x" });
  const dir = folder({ "data/a.txt": "a", "Dockerfile": "FROM scratch\n" });
  const bad: [string, object, RegExp][] = [
    ["特権", { privileged: true }, /privileged: 特権のコンテナは使えない。この指定を消す/],
    ["権限の追加", { cap_add: ["SYS_ADMIN"] }, /cap_add: 権限（capability）は足せない/],
    ["装置", { devices: ["/dev/sda:/dev/sda"] }, /devices: ホストの装置は渡せない/],
    ["ホストのネットワーク", { network_mode: "host" }, /network_mode: ネットワークは世界の中のものだけ/],
    ["ホストを指す名前", { extra_hosts: ["host.docker.internal:host-gateway"] }, /extra_hosts/],
    ["ホストの名前空間", { pid: "host" }, /pid: ホストや他のコンテナの名前空間は使えない/],
    ["隔離を緩める", { security_opt: ["seccomp:unconfined"] }, /security_opt/],
    ["Docker のソケット", { volumes: ["/var/run/docker.sock:/var/run/docker.sock:ro"] }, /Docker のソケットは渡せない/],
    ["書き込める bind", { volumes: ["./data:/data"] }, /ホストのフォルダーには書かせない。読むだけなら末尾に :ro を付ける/],
    ["書き込める bind（長い書き方）", { volumes: [{ type: "bind", source: "./data", target: "/data" }] }, /ホストのフォルダーには書かせない/],
    ["アプリのフォルダーの外", { volumes: [`${path.join(outside, "secret.txt")}:/s:ro`] }, /アプリのフォルダー（.*）の外/],
    ["自分のフォルダー", { volumes: ["~/.ssh:/ssh:ro"] }, /ホストの自分のフォルダーは渡せない/],
    ["ホストの環境変数の引き継ぎ", { environment: ["API_KEY"] }, /API_KEY に値が無い。ホストの環境変数は渡さない/],
    ["ホストの環境変数の引き継ぎ（組）", { environment: { API_KEY: null } }, /API_KEY に値が無い/],
    ["ポート", { ports: ["80:80"] }, /ポートは開けない/],
    ["ビルドの文脈が外", { build: path.join(outside) }, /context はアプリのフォルダー（.*）の中にする/],
    ["ビルドにホストのネットワーク", { build: { context: ".", network: "host" } }, /network は使えない/],
    ["ビルドに ssh の鍵", { build: { context: ".", ssh: ["default"] } }, /ssh は使えない/],
    ["知らない項目", { isolation: "process" }, /isolation: この項目は使えない（使えるのは image/],
  ];
  for (const [name, extra, message] of bad) {
    test(name, () => {
      assert.throws(() => resolve(dir, { web: { port: 80 }, containers: { web: { image: "x", ...extra } } }), (e: Error) => e instanceof ValidationError && message.test(e.message));
    });
  }

  test("compose の名前付きボリュームは、ホストのフォルダーを指す書き方を断る", () => {
    const d = folder({ "compose.yaml": stringify({ services: { web: { image: "x", volumes: ["root:/host"] } }, volumes: { root: { driver: "local", driver_opts: { type: "none", o: "bind", device: "/" } } } }) });
    assert.throws(() => resolve(d, { compose: "compose.yaml", web: { port: 80 } }), /volumes\.root の driver, driver_opts は使えない/);
  });

  test("取り込む compose でも、危ない指定は読み飛ばさずに断る。危なくない指定（false や空）は通す", () => {
    const d = folder({ "compose.yaml": stringify({ services: { web: { image: "x", privileged: true } } }) });
    assert.throws(() => resolve(d, { compose: "compose.yaml", web: { port: 80 } }), /privileged/);
    resolve(dir, { web: { port: 80 }, containers: { web: { image: "x", privileged: false, cap_add: [], cap_drop: ["ALL"] } } });
  });
});

describe("書き忘れ", () => {
  const dir = folder({});
  const two = { web: { image: "x" }, db: { image: "y" } };

  test("コンテナが複数なら、画面のコンテナを書く", () => {
    assert.throws(() => resolve(dir, { web: { port: 80 }, containers: two }), /web\.container: コンテナが 2 個あるので、画面を出すコンテナを書く（web, db）/);
  });

  test("準備や権限の手の置き換える文字と、相手のコンテナの名前を確かめる", () => {
    const app = { web: { container: "web", port: 80 }, containers: two, permissions: { approve: { grant: [{ exec: ["x", "{{actor.email}}"] }], revoke: [{ exec: ["x"], in: "nope" }] } } };
    assert.throws(() => resolve(dir, app), (e: Error) => /\{\{actor\.email\}\} は使えない/.test(e.message) && /in の nope というコンテナは無い/.test(e.message));
  });

  test("版の入れ替えと権限の変更は、World に定義の無い名前を、Scenario を読むときに断る", () => {
    const w = parseWorld(world({ web: { port: 80 }, containers: { web: { image: "x" } }, versions: { v2: { containers: { web: { image: "x:2" } } } }, permissions: { approve: { grant: [{ exec: ["g"] }], revoke: [{ exec: ["r"] }] } } }));
    const scenario = (action: object) => ({ name: "s", start: "09:00", stop: { at: "10:00" }, events: [{ id: "c", type: "deploy", at: "09:30", action }] });
    parseScenario(scenario({ kind: "app_version", service: "tracker", ref: "v2" }), w);
    parseScenario(scenario({ kind: "app_version", service: "tracker", ref: "initial" }), w);
    parseScenario(scenario({ kind: "permission_change", actor: "aoki", grant: ["approve"] }), w);
    assert.throws(() => parseScenario(scenario({ kind: "app_version", service: "tracker", ref: "v3" }), w), /tracker に版 v3 が無い。services\.tracker\.versions に書く（今ある版: initial, v2）/);
    assert.throws(() => parseScenario(scenario({ kind: "app_version", service: "mailpit", ref: "v2" }), w), /mailpit はアプリではない/);
    assert.throws(() => parseScenario(scenario({ kind: "permission_change", actor: "aoki", revoke: ["admin"] }), w), /権限 admin の定義が無い。.*（今ある権限: tracker: approve）/);
  });
});

test("イメージが宣言している置き場は、書き忘れていても名前付きボリュームにする", () => {
  const c = { image: "x", environment: {}, depends_on: {}, volumes: [{ type: "volume" as const, source: "data", target: "/app/data", read_only: false }], tmpfs: ["/cache"] };
  const out = coverImageVolumes("web", c, ["/app/data", "/app/files/", "/cache"]);
  assert.deepEqual(out.volumes.map((m) => [m.source, m.target]), [["data", "/app/data"], ["web-app-files", "/app/files"]]);
});

test("同梱の World は、危ない指定の検査を通る", () => {
  for (const f of fs.readdirSync("worlds").filter((f) => f.endsWith(".yaml"))) {
    const { world: w, baseDir } = loadWorld(path.join("worlds", f));
    resolveWorld(w, baseDir, () => "abc123");
  }
});
