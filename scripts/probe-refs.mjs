// Driver の診断用: Pleiad の画面で、snapshot で得た ref が時間がたつと使えなくなるか（再描画で要素が作り直されるか）を調べる。
// LLM は使わない。使い方: node scripts/probe-refs.mjs <out_dir> [待ち秒=6]
// 事前に npm run build（dist/）が要る。終わると compose down -v する。
import fs from "node:fs";
import path from "node:path";
import { loadWorld, resolveWorld } from "../dist/src/load.js";
import { Infra, gitResolveRef } from "../dist/src/infra/infra.js";

const out = path.resolve(process.argv[2] ?? "runs/probe-refs");
const waitSec = Number(process.argv[3] ?? 6);
fs.mkdirSync(out, { recursive: true });
const { world, baseDir } = loadWorld(path.resolve("worlds/pleiad_team.yaml"));
const rw = resolveWorld(world, baseDir, gitResolveRef);
const infra = new Infra(rw, path.basename(out).replace(/[^a-z0-9_-]/gi, "-"), out);
const report = [];
const say = (...a) => {
  const line = a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
  report.push(line);
  console.log(line);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const refOf = (snap, re) => {
  for (const l of snap.split("\n")) {
    if (re.test(l)) {
      const m = /\[ref=(e\d+)\]/.exec(l);
      if (m) return m[1];
    }
  }
  return null;
};
const TARGETS = [
  ["通知", /button "通知"/],
  ["ダイアログのログイン", /button "ログイン"/],
  ["フォルダーを選ぶ", /button "フォルダーを選ぶ/],
  ["会話を始める", /button "会話を始める"/],
];
const table = (snap) => Object.fromEntries(TARGETS.map(([n, re]) => [n, refOf(snap, re)]));
const brief = (r) => ({ ok: r.ok, rtt: r.rtt, code: r.error?.code, detail: (r.error?.detail ?? r.error?.message ?? "").split("\n").slice(0, 8).join(" | ") });

try {
  await infra.prepareImages(console.log);
  infra.writeCompose();
  await infra.up();
  say("up_to_ready_ms", infra.timings.up_to_ready_ms);
  const ws = infra.rpc("ws-sato");

  const g = await ws.call("browser.goto", { url: infra.pleiadUrl(), screenshot: false });
  const s1 = g.result.snapshot;
  say("t=0   s1", table(s1));
  fs.writeFileSync(path.join(out, "snap1.txt"), s1);

  // 連続した 2 回（Actor の LLM を待たない場合）
  const sq = (await ws.call("browser.snapshot", { screenshot: false })).result.snapshot;
  say("t=~1s 連続の snapshot", table(sq));

  await sleep(waitSec * 1000);
  const s2 = (await ws.call("browser.snapshot", { screenshot: false })).result.snapshot;
  say(`t=+${waitSec}s s2`, table(s2));
  fs.writeFileSync(path.join(out, "snap2.txt"), s2);

  // ベンチ: snapshot → LLM の返事を待つ分だけ待つ → 同じ古い ref を「探し直しなし（従来）」と「探し直しあり」で押せるか。
  // trial: true は押さずに「押せる状態か」だけ確かめる（画面の状態を変えない）。
  const N = Number(process.argv[4] ?? 8);
  const latency = Number(process.argv[5] ?? 4500);
  const bench = { legacy: { ok: 0, fail: 0, codes: {} }, recover: { ok: 0, fail: 0, codes: {} } };
  const rows = [];
  for (let i = 1; i <= N; i++) {
    const snap = (await ws.call("browser.snapshot", { screenshot: false })).result.snapshot;
    const ref = refOf(snap, /button "ログイン"/);
    await sleep(latency);
    const a = await ws.call("browser.click", { ref, trial: true, no_recover: true, screenshot: false });
    const b = await ws.call("browser.click", { ref, trial: true, screenshot: false });
    for (const [k, r] of [["legacy", a], ["recover", b]]) {
      if (r.ok) bench[k].ok++;
      else {
        bench[k].fail++;
        bench[k].codes[r.error.code] = (bench[k].codes[r.error.code] ?? 0) + 1;
      }
    }
    const recovered = [...a.events, ...b.events].filter((e) => e.type === "ref_recovered").length;
    rows.push({ i, ref, legacy: a.ok ? "ok" : a.error.code, recover: b.ok ? "ok" : b.error.code, recovered_events: recovered, legacy_rtt: a.rtt, recover_rtt: b.rtt });
  }
  say(`ベンチ（snapshot → ${latency}ms 待つ → 同じ ref で押せるか。N=${N}）`);
  for (const r of rows) say("  ", r);
  say("ベンチ結果", bench);
  fs.writeFileSync(path.join(out, "bench.json"), JSON.stringify({ n: N, latency_ms: latency, bench, rows }, null, 2));

  // 実際に押して、ダイアログのログインが進むか
  const s3 = (await ws.call("browser.snapshot", { screenshot: false })).result.snapshot;
  const fresh = refOf(s3, /button "ログイン"/);
  say("新しい ref", fresh, "ダイアログが残っているか:", /dialog "Pleiad へようこそ"/.test(s3));
} catch (e) {
  say("ERROR", String(e?.stack ?? e));
} finally {
  await infra.closeRpcs().catch(() => {});
  const ms = await infra.down(true).catch(() => null);
  say("down -v ms", ms);
  fs.writeFileSync(path.join(out, "probe.txt"), report.join("\n") + "\n");
}
