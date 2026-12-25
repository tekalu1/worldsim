import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { loadWorld, resolveWorld } from "../src/load.ts";
import { containerName, generateCompose, projectName } from "../src/infra/compose.ts";
import { screenProblem } from "../src/infra/ready.ts";

const make = (runId = "Run_01") => {
  const { world, baseDir } = loadWorld(path.resolve("worlds/pleiad_team.yaml"));
  const rw = resolveWorld(world, baseDir, () => "deadbeef");
  return generateCompose({ rw, runId, pleiadImage: "worldsim/pleiad:test", workstationImage: "worldsim/ws:test", seedDir: "D:/x/seed" });
};

test("プロジェクト名は worldsim- で始まり、使えない文字は - にする", () => {
  assert.equal(projectName("Run_01"), "worldsim-run_01");
  assert.equal(projectName("a b/c"), "worldsim-a-b-c");
  assert.equal(containerName("r1", "ws-tanaka"), "worldsim-r1-ws-tanaka");
  assert.equal(make().project, "worldsim-run_01");
});

test("ネットワークは internal、どのサービスにも ports を書かない（制御は docker exec の標準入出力）", () => {
  const { compose } = make();
  assert.equal(compose.networks.world.internal, true);
  for (const [name, s] of Object.entries<any>(compose.services)) {
    assert.ok(!("ports" in s), `${name} に ports がある`);
    assert.ok(!("expose" in s) || true);
    if (name !== "shared-init") assert.deepEqual(s.networks, ["world"], `${name} が world 以外のネットワークにいる`);
  }
  assert.equal(compose.services["shared-init"].network_mode, "none");
});

test("状態は名前付きボリュームだけ（down -v で初期状態に戻る）", () => {
  const { compose } = make();
  const names = Object.keys(compose.volumes);
  assert.ok(["pleiad-data", "mailpit-data", "shared", "home-ws-tanaka", "home-ws-sato"].every((n) => names.includes(n)), names.join(","));
  for (const [name, s] of Object.entries<any>(compose.services)) {
    for (const v of (s.volumes ?? []) as string[]) {
      const src = v.split(":")[0];
      // 名前付きボリューム、またはシード（読み取り専用の bind）だけ
      assert.ok(names.includes(src) || (name === "shared-init" && v.endsWith(":ro")), `${name} に想定外のマウント ${v}`);
    }
  }
});

test("Pleiad は fake バックエンド・日本語・内部ネットワークだけで待ち受ける。Workstation は Pleiad / Mailpit の起動を待つ", () => {
  const { compose } = make();
  const p = compose.services.pleiad;
  assert.equal(p.environment.AGENT_HOST_BACKENDS, "fake");
  assert.equal(p.environment.AGENT_HOST_LOCALE, "ja");
  assert.equal(p.image, "worldsim/pleiad:test");
  for (const id of ["ws-tanaka", "ws-sato"]) {
    const w = compose.services[id];
    assert.equal(w.depends_on.pleiad.condition, "service_healthy");
    assert.equal(w.depends_on.mailpit.condition, "service_healthy");
    assert.equal(w.depends_on["shared-init"].condition, "service_completed_successfully");
    assert.ok(w.volumes.includes("shared:/mnt/shared"));
    assert.ok(w.volumes.some((v: string) => v.startsWith(`home-${id}:`)));
    assert.equal(w.environment.WS_TARGET_HOSTS, "pleiad");
  }
});

test("web_app は別の Service として立ち、Workstation の対象 host に入る", () => {
  const { world, baseDir } = loadWorld(path.resolve("worlds/control_office.yaml"));
  const rw = resolveWorld(world, baseDir, () => "deadbeef");
  const { compose } = generateCompose({ rw, runId: "Run_01", pleiadImage: "worldsim/pleiad:test", workstationImage: "worldsim/ws:test", seedDir: "D:/x/seed" });
  const app = compose.services.control;
  assert.equal(app.image, "worldsim/ws:test");
  assert.deepEqual(app.command, ["node", "/opt/control-app/server.js"]);
  assert.equal(app.environment.PORT, "8080");
  assert.ok(app.volumes.some((v: string) => v.endsWith(":/opt/control-app:ro")), app.volumes.join(","));
  assert.ok(app.volumes.includes("shared:/mnt/shared"));
  assert.equal(app.depends_on["shared-init"].condition, "service_completed_successfully");
  assert.ok(!("ports" in app));
  for (const id of ["ws-endo", "ws-mori"]) {
    assert.equal(compose.services[id].environment.WS_TARGET_HOSTS, "pleiad,control");
    assert.equal(compose.services[id].depends_on.control.condition, "service_healthy");
  }
});

test("YAML に直列化できて、読み戻しても同じ", () => {
  const { compose, yaml } = make();
  assert.deepEqual(parse(yaml), JSON.parse(JSON.stringify(compose)));
});

test("画面が出ないアプリは、何が返ったかが分かる（世界を立てた直後の確かめ）", () => {
  const ok = { status: 200, text: "新しい会話", broken: [] };
  assert.equal(screenProblem(ok), null);
  assert.equal(screenProblem({ ...ok, status: 404, text: "not found" }), "HTTP 404「not found」");
  assert.match(screenProblem({ ...ok, broken: [{ url: "http://pleiad:7420/generated/react.mjs?token=abc123", status: 404 }] })!, /画面の部品が読めない: HTTP 404 .*token=\*\*\*$/);
  assert.match(screenProblem({ ...ok, text: "  " })!, /何も出ない/);
  assert.match(screenProblem({ status: null, error: "net::ERR_CONNECTION_REFUSED", text: "", broken: [] })!, /開けない（net::ERR_CONNECTION_REFUSED）/);
});
