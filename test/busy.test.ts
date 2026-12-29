// 裏で処理をするアプリ（World の web.busy）の待ち。時計の進め方は、本物の時計を差し替えて確かめる。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { Engine, type EngineActor } from "../src/core/engine.ts";
import type { LlmRequest } from "../src/core/llm.ts";
import { ScriptedProvider } from "../src/llm/scripted.ts";
import { parseWorld, resolveWorld } from "../src/load.ts";
import { office } from "../src/embed/office.ts";
import { BusyClock, type BusyState } from "../src/infra/busy-clock.ts";
import { DockerEnvironment, type DockerEnvironmentOptions } from "../src/infra/docker-env.ts";
import { runSimulation } from "../src/run.ts";
import { ScenarioSchema } from "../src/core/schema.ts";

const MIN = 60_000;

const world = (web: Record<string, unknown> = {}, app: Record<string, unknown> = {}) => {
  const o = office({ name: "busy", people: [{ id: "staff", name: "担当", role: "確認", goal: "結果を見る" }] });
  o.infrastructure.services = {
    mail: { kind: "mailpit" },
    shared: { kind: "shared_folder", files: [] },
    maker: { kind: "app", web: { port: 8080, ...web }, containers: { web: { image: "node:22-alpine" } }, ...app },
  };
  return o;
};
const resolved = (web?: Record<string, unknown>, app?: Record<string, unknown>) => resolveWorld(parseWorld(world(web, app)), process.cwd(), () => null).resolved.apps.maker;

describe("World の書き方", () => {
  test("省くとコンテナは画面の物、上限は 900 秒になる", () => {
    assert.deepEqual(resolved({ busy: { command: ["pgrep", "make"] } }).web.busy, { command: ["pgrep", "make"], container: "web", timeout: 900 });
    const two = { containers: { web: { image: "a" }, worker: { image: "b" } } };
    assert.deepEqual(resolved({ container: "web", busy: { command: ["pgrep", "make"], in: "worker", timeout: 60 } }, two).web.busy, { command: ["pgrep", "make"], container: "worker", timeout: 60 });
  });

  test("書かなければ、解決した World に項目を足さない", () => {
    assert.deepEqual(Object.keys(resolved().web), ["container", "port", "path", "ready"]);
  });

  test("無いコンテナ・版の入れ替えで消えるコンテナ・空のコマンドは、始める前に誤りにする", () => {
    assert.throws(() => resolved({ busy: { command: ["x"], in: "worker" } }), /web\.busy\.in: worker というコンテナは無い/);
    assert.throws(
      () => resolved({ container: "web", busy: { command: ["x"], in: "worker" } }, { containers: { web: { image: "a" }, worker: { image: "b" } }, versions: { v2: { containers: { worker: null } } } }),
      /versions\.v2: web\.busy のコマンドを動かすコンテナ worker は消せない/,
    );
    assert.throws(() => resolved({ busy: { command: [] } }));
    assert.throws(() => resolved({ busy: { command: ["x"], timeout: 5 } }));
  });
});

/** 決めた長さを待つ人と、本物の時計で動くアプリ。sleep と確かめのたびに、本物の時計が進む。 */
function stage(o: {
  /** 本物の時刻 → 処理中か。 */
  state: (wall: number) => BusyState;
  /** 本物の時刻 → 画面。 */
  screen?: (wall: number) => string;
  /** 人の 1 手。省くと 10 分待って終わる。 */
  turn?: (n: number, now: number) => { durationMs: number; idle?: boolean; interruptible?: boolean; acting?: boolean };
  timeout?: number;
  /** 1 手を考えるのにかかる、本物の時間。 */
  think?: number;
  host?: string | null;
  stopAt?: number;
}) {
  let wall = 0;
  let seen = "";
  const turns: { now: number; wall: number }[] = [];
  const facts: Record<string, unknown>[] = [];
  const moves: number[] = [];
  const screen = o.screen ?? (() => "");
  let clock: BusyClock | undefined;
  const person: EngineActor = {
    id: "p",
    takeTurn: async (now) => {
      turns.push({ now, wall });
      seen = screen(wall);
      wall += o.think ?? 0;
      const n = turns.length;
      return o.turn?.(n, now) ?? (n === 1 ? { durationMs: 10 * MIN, interruptible: true } : { durationMs: 0, idle: true });
    },
  };
  const engine: Engine = new Engine(0, o.stopAt ?? 60 * MIN, {
    onAdvance: async (now) => {
      moves.push(now);
      clock?.advanced(now);
    },
    beforeAdvance: async (now, next) => clock?.tick(now, next) ?? false,
  });
  engine.addActor(person);
  clock = new BusyClock({
    apps: { maker: { command: ["x"], container: "web", timeout: o.timeout ?? 900 } },
    check: async () => {
      wall += 100;
      return o.state(wall);
    },
    changed: async () => screen(wall) !== seen,
    run: {
      actors: [{ id: "p", browserHost: o.host === undefined ? "maker" : o.host }] as never,
      world: { actors: [{ id: "p", workstation: "pc" }] } as never,
      log: { fact: (t: number, type: string, data: object) => facts.push({ t, type, ...data }) } as never,
      isWaiting: (id) => engine.isWaiting(id),
      wake: (id, at, opts) => void engine.wake(id, at, opts),
      passTo: (at) => engine.passTo(at),
      say: () => {},
      now: () => engine.now,
    },
    wall: () => wall,
    sleep: async (ms) => void (wall += ms),
  });
  const press = () => clock!.pressed("p");
  return { engine, turns, facts, moves, press, close: () => clock!.close(), wall: () => wall };
}

describe("時計の進め方", () => {
  test("処理中でなければ、予定へ一度に飛ぶ", async () => {
    const s = stage({ state: () => "idle" });
    await s.engine.run();
    assert.deepEqual(s.turns.map((t) => t.now), [0, 10 * MIN]);
    assert.deepEqual(s.moves, [10 * MIN]);
    assert.ok(s.wall() < 1000);
    assert.deepEqual(s.facts, []);
  });

  test("処理中は本物の時間に合わせて進め、終わったら待っている人を起こす", async () => {
    const s = stage({ state: (w) => (w < 90_000 ? "busy" : "idle") });
    await s.engine.run();
    const woke = s.turns[1];
    assert.ok(woke.now >= 90_000 && woke.now < 100_000, `${woke.now}`);
    assert.ok(Math.abs(woke.now - woke.wall) < 1000, "世界の時計と本物の時計が合っている");
    assert.ok(s.moves.every((m, i) => i === 0 || m > s.moves[i - 1]), "時計は戻らない");
    assert.equal(s.facts.length, 1);
    assert.equal(s.facts[0].type, "busy_wait");
    assert.equal(s.facts[0].ended, "done");
    assert.ok(Math.abs(Number(s.facts[0].real_ms) - 90_000) < 10_000);
  });

  test("処理の間に画面が変わったら起こし、続けて起こす間を 30 秒・1 分・2 分・4 分と空ける", async () => {
    const s = stage({
      state: (w) => (w < 20 * MIN ? "busy" : "idle"),
      screen: (w) => String(Math.floor(w / 5000)), // 5 秒ごとに変わり続ける
      turn: (_n, now) => (now < 20 * MIN ? { durationMs: 30 * MIN, interruptible: true } : { durationMs: 0, idle: true }),
      timeout: 3600,
    });
    await s.engine.run();
    const gaps = s.turns.slice(2, 8).map((t, i) => Math.round((t.now - s.turns[i + 1].now) / 1000));
    for (const [i, want] of [30, 60, 120, 240, 240].entries()) assert.ok(gaps[i] >= want && gaps[i] < want + 10, `${i + 1} 回目の間 ${gaps[i]} 秒`);
  });

  test("予定が先に来れば、処理の途中でもその時刻に進む。終わりの時刻は越えない", async () => {
    const s = stage({ state: () => "busy", turn: () => ({ durationMs: 40_000 }), stopAt: 100_000 });
    const r = await s.engine.run();
    assert.deepEqual(s.turns.map((t) => t.now), [0, 40_000, 80_000]);
    assert.deepEqual(r, { reason: "stop_time", now: 100_000 });
    s.close();
    assert.equal(s.facts.at(-1)!.ended, "run_end");
  });

  test("上限まで待っても終わらなければ、1 度だけ記録に残して、いつもどおりに進む", async () => {
    const s = stage({ state: () => "busy", timeout: 60 });
    await s.engine.run();
    assert.deepEqual(s.turns.map((t) => t.now), [0, 10 * MIN]);
    assert.ok(s.wall() > 60_000 && s.wall() < 70_000);
    assert.deepEqual(s.facts.map((f) => [f.type, f.service, f.timeout]), [["busy_wait_limit", "maker", 60]]);
  });

  test("上限を越えた処理が終わったら、時計を戻さずに待っている人を起こし、次の処理はまた待つ", async () => {
    const s = stage({
      state: (w) => (w < 65_000 || (w > 80_000 && w < 100_000) ? "busy" : "idle"),
      timeout: 60,
      turn: (n) => (n < 25 ? { durationMs: 2 * MIN, interruptible: true } : { durationMs: 0, idle: true }),
      think: 3000,
    });
    await s.engine.run();
    assert.ok(s.moves.every((m, i) => i === 0 || m > s.moves[i - 1]));
    assert.equal(s.facts.filter((f) => f.type === "busy_wait_limit").length, 1);
    const waits = s.facts.filter((f) => f.type === "busy_wait");
    assert.equal(waits.length, 2);
    assert.ok(waits.every((f) => f.ended === "done"));
    assert.ok(Number(waits[1].real_ms) > 10_000 && Number(waits[1].real_ms) < 25_000, `${waits[1].real_ms}`);
  });

  test("コマンドを動かせないときは待たず、続く間は 1 度だけ記録に残す", async () => {
    const s = stage({ state: () => "broken", turn: (n) => (n < 5 ? { durationMs: MIN } : { durationMs: 0, idle: true }) });
    await s.engine.run();
    assert.deepEqual(s.turns.map((t) => t.now), [0, 1, 2, 3, 4].map((x) => x * MIN));
    assert.deepEqual(s.facts.map((f) => f.type), ["busy_check_failed"]);
  });

  test("ほかの画面を開いている人は起こさない", async () => {
    const s = stage({ state: (w) => (w < 30_000 ? "busy" : "idle"), screen: (w) => String(w), host: "elsewhere" });
    await s.engine.run();
    assert.deepEqual(s.turns.map((t) => t.now), [0, 10 * MIN]);
  });

  test("待つ前に終わった短い処理は、画面が変わっていれば 1 度だけ見せる", async () => {
    const s = stage({
      state: () => "idle",
      screen: (w) => (w < 50 ? "前" : "後"),
      turn: (n) => {
        if (n === 1) s.press();
        return n < 3 ? { durationMs: 5 * MIN, interruptible: true } : { durationMs: 0, idle: true };
      },
    });
    await s.engine.run();
    assert.deepEqual(s.turns.map((t) => t.now), [0, 0, 5 * MIN]);
  });
});

describe("コンテナの環境とのつなぎ", () => {
  const setup = (busy?: object, state: BusyState = "idle") => {
    const ops: string[] = [];
    const facts: unknown[][] = [];
    const infra: any = {
      apps: { maker: { web: { container: "web", port: 80, path: "/", ready: {}, ...(busy ? { busy } : {}) } } },
      standIn: undefined,
      setClock: async () => {},
      appBusy: async () => (ops.push("check"), state),
      rpc: () => ({ call: async (op: string) => (ops.push(op), { ok: true, result: { changed: false }, events: [], ms: 0, rtt: 0 }) }),
    };
    const env = new DockerEnvironment({ rw: { world: { actors: [{ id: "p", workstation: "pc" }] } }, infra } as unknown as DockerEnvironmentOptions);
    let now = 1000;
    const run: any = {
      startMs: 1000,
      now: () => now,
      actors: [{ id: "p", browserHost: "maker" }],
      world: { actors: [{ id: "p", workstation: "pc" }] },
      log: { fact: (...a: unknown[]) => facts.push(a) },
      isWaiting: () => true,
      wake: () => {},
      passTo: async (at: number) => {
        now = Math.max(now, at);
        await env.setTime(now);
      },
      say: () => {},
    };
    return { env, infra, run, ops, facts };
  };

  test("web.busy を書かない世界では、確かめも画面ののぞき見もせず、時計も待たせない", async () => {
    const s = setup();
    await s.env.attach(s.run);
    s.env.onBrowserAction("p");
    assert.equal(await s.env.settle(1000, 10 * MIN), false);
    await s.env.setTime(10 * MIN);
    s.env.finishing(s.run, 10 * MIN);
    assert.deepEqual(s.ops, []);
    assert.deepEqual(s.facts, []);
  });

  test("web.busy のコマンドを動かせなければ、人物を動かす前に止める", async () => {
    const s = setup({ command: ["nope"], container: "web", timeout: 60 }, "broken");
    await assert.rejects(s.env.attach(s.run), /maker の web\.busy のコマンドを.*動かせない: nope/s);
  });

  test("web.busy を書いた世界は、処理中の間だけ時計を進めながら待つ", async () => {
    const s = setup({ command: ["x"], container: "web", timeout: 60 }, "busy");
    await s.env.attach(s.run);
    assert.deepEqual(s.ops, ["check", "sys.watch_screen"]);
    assert.equal(await s.env.settle(1000, 1000 + 50), true);
    assert.ok(s.ops.includes("sys.screen_changed") || s.run.now() === 1050);
  });

  test("時計を合わせる応答で届いた出来事は、合わせる前の時刻の事実として残す", async () => {
    const s = setup();
    await s.env.attach(s.run);
    s.infra.setClock = async () => s.infra.onEvents("pc", [{ ts: "2030-01-02T00:00:00.000Z", type: "http_error", status: 500, method: "GET", url: "http://maker/state" }]);
    await s.env.setTime(5 * MIN);
    await s.env.setTime(6 * MIN);
    const e = { actor: "p", browser_ts: "2030-01-02T00:00:00.000Z", status: 500, method: "GET", url: "http://maker/state" };
    assert.deepEqual(s.facts, [[1000, "http_error", e], [5 * MIN, "http_error", e]]);
  });
});

// WORLDSIM_TEST_DOCKER=1 で実際のコンテナとブラウザーを使う。
describe("実際のコンテナで", { skip: process.env.WORLDSIM_TEST_DOCKER !== "1" }, () => {
  /** 押すと、裏で sleep を動かす画面。終わると「結果を開く」が出る。数えている秒は、押せる物でも見出しでもない。 */
  const server = (seconds: number) => `
    const { spawn } = require("node:child_process");
    let state = "idle";
    require("node:http").createServer((req, res) => {
      if (req.url === "/start") { state = "busy"; spawn("sleep", ["${seconds}"]).on("exit", () => { state = "done"; }); }
      if (req.url === "/lost") { res.statusCode = 503; return res.end(); }
      if (req.url !== "/") return res.end(state);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(\`<h1>作成</h1><button id=go>作り始める</button><p id=n></p><div id=out></div><script>
        let n = 0;
        go.onclick = async () => { go.disabled = true; await fetch("/start", { method: "POST" }); setTimeout(() => fetch("/lost"), 3000); };
        setInterval(async () => {
          const s = await (await fetch("/state")).text();
          document.getElementById("n").textContent = s + " " + n++;
          if (s === "done" && !out.firstChild) out.innerHTML = "<button>結果を開く</button>";
        }, 500);
      </script>\`);
    }).listen(8080);`;

  const run = async (seconds: number, busy: object | undefined) => {
    const w = world(busy ? { busy } : {}, { containers: { web: { image: "node:22-alpine", command: ["node", "-e", server(seconds)] } } });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-busy-"));
    const click = (name: string) => (req: LlmRequest) => ({ thought: "", action: { type: "click", ref: new RegExp(`button "${name}"[^\\n]*\\[ref=([^\\]]+)\\]`).exec(req.prompt)?.[1] ?? "e0" } });
    const provider = new ScriptedProvider({
      staff: [
        { thought: "", action: { type: "goto", url: "http://maker:8080/" } },
        click("作り始める"),
        { thought: "", action: { type: "wait", minutes: 10 } },
        click("結果を開く"),
        { thought: "", action: { type: "finish" } },
      ],
    });
    try {
      const scenario = ScenarioSchema.parse({ name: "busy", start: "09:00", stop: { at: "10:00" }, events: [] });
      const r = await runSimulation({ world: parseWorld(w), baseDir: process.cwd(), scenario, outDir: dir, provider, log: () => {} });
      const lines = (f: string) => fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const facts = lines("facts.jsonl");
      const steps = lines("actors.jsonl");
      return { r, facts, steps, meta: JSON.parse(fs.readFileSync(path.join(dir, "run_meta.json"), "utf8")), of: (type: string) => facts.filter((f) => f.type === type) };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const waited = (steps: any[]) => (steps[3].began - steps[2].t) / 1000;

  test("処理が終わるまで時計を合わせて待ち、できた物をそのまま押せる", async () => {
    const x = await run(40, { command: ["pgrep", "sleep"] });
    assert.equal(x.r.script_failures, undefined);
    assert.equal(x.steps[3].action.type, "click");
    assert.ok(waited(x.steps) > 20 && waited(x.steps) < 70, `待った ${waited(x.steps)} 秒`);
    assert.deepEqual(x.of("busy_wait").map((f) => [f.service, f.ended]), [["maker", "done"]]);
    // 待つ間に起きた通信の失敗も残る
    assert.ok(x.of("http_error").some((f) => f.actor === "staff" && f.status === 503 && f.step === undefined));
    assert.equal(x.meta.busy_wait_limits, undefined);
  });

  test("上限を越えたら記録に残して、待たずに進む", async () => {
    const x = await run(600, { command: ["pgrep", "sleep"], timeout: 10 });
    assert.deepEqual(x.of("busy_wait_limit").map((f) => [f.service, f.timeout]), [["maker", 10]]);
    assert.deepEqual(x.meta.busy_wait_limits, ["maker"]);
    assert.equal(waited(x.steps), 600);
  });

  test("web.busy を書かなければ、待たずに時計だけが進む", async () => {
    const x = await run(600, undefined);
    assert.equal(waited(x.steps), 600);
    assert.deepEqual(x.facts.filter((f) => String(f.type).startsWith("busy_")), []);
  });
});
