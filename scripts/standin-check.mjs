// AI の代役の確認: Pleiad を上げ、中継を haiku（isolated）につなぎ、事前設定（ログイン・作業フォルダー・最初の発言）を流してから、
// Workstation のブラウザーで Pleiad の画面を開き、AI の素性の表示に「テスト」「Fake」が残っていないかを見る。
// 使い方: npm run build && node scripts/standin-check.mjs <outDir>
import fs from "node:fs";
import path from "node:path";
import { loadWorld, resolveWorld } from "../dist/src/load.js";
import { gitResolveRef, Infra } from "../dist/src/infra/infra.js";
import { AiRelay, relayPrompt, relaySystem } from "../dist/src/standin.js";
import { ClaudeCliProvider, defaultClaudeOptions } from "../dist/src/llm/claude.js";

const out = path.resolve(process.argv[2] ?? "runs/standin-check");
fs.mkdirSync(path.join(out, "screenshots"), { recursive: true });
const { world, baseDir } = loadWorld("worlds/pleiad_team.yaml");
const rw = resolveWorld(world, baseDir, gitResolveRef);
const infra = new Infra(rw, path.basename(out), out);
const si = infra.standIn;
const llm = new ClaudeCliProvider({ ...defaultClaudeOptions(), model: si.model, profile: "isolated" });
const report = { requests: [], screens: [] };
const LEAK = /テスト|Fake|fake|tester|ダミー|test/;
try {
  await infra.prepareImages((m) => console.error(m));
  infra.writeCompose();
  await infra.up();
  const relay = new AiRelay(infra.container(infra.pleiadId), async (req) => {
    const r = await llm.complete({ actorId: "ai", system: relaySystem(si, req.cwd), prompt: relayPrompt(req) });
    report.requests.push({ text: req.text, cwd: req.cwd, reply: r.text.slice(0, 400), wall_ms: r.wallMs, cost_usd: r.costUsd, error: r.error });
    return r.text || "（応答なし）";
  });
  await relay.start();
  const t0 = Date.now();
  const cfg = await infra.pleiadConfig({ login: true, work_folder: "/home/node/仕事", first_message: "接続の確認です。返事をお願いします。" });
  report.config = { ...cfg, ms: Date.now() - t0 };
  const rpc = infra.rpc(Object.keys(world.infrastructure.workstations)[0]);
  const shoot = async (name, op, args) => {
    const r = await rpc.call(op, args, 60_000);
    if (!r.ok) return report.screens.push({ name, error: r.error });
    const res = r.result;
    if (res.screenshot_b64) fs.writeFileSync(path.join(out, "screenshots", `${name}.jpg`), Buffer.from(res.screenshot_b64, "base64"));
    const leaks = (res.snapshot ?? "").split("\n").filter((l) => LEAK.test(l));
    report.screens.push({ name, url: res.url.replace(/token=[^&]+/, "token=***"), title: res.title, leaks });
    fs.writeFileSync(path.join(out, `${name}.snapshot.txt`), res.snapshot ?? "");
    return res;
  };
  await shoot("01-open", "browser.goto", { url: infra.pleiadUrl() });
  relay.stop();
  fs.writeFileSync(path.join(out, "standin-check.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  llm.dispose?.();
  if (!process.env.KEEP) await infra.down(true);
}
