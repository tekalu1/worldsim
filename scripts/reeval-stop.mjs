// 終わった Run の記録から、Scenario の「終わりの条件」を後から当て直す（条件を直したとき、前の Run を新しい条件で数え直すため）。
// 控えは facts（客観の記録）とそれに対応する世界の中身からだけ作る（actors.jsonl の考え・自己申告は使わない）:
//   伝達 = メール（facts の mail_sent の順番・宛先と、そのメールを送った操作の本文）と発言（facts の say。話した人・声が届いた人・言葉）
//   ファイル = shared_files.json
// 元の記録は書き換えない。結果は標準出力と --json の先（別のファイル）にだけ書く。
// 使い方: node scripts/reeval-stop.mjs <Run のフォルダー> --world worlds/pleiad_team.yaml --scenario scenarios/first_task.yaml [--json out.json]
import fs from "node:fs";
import path from "node:path";
import { evalCondition, mailCondAsMessage, mailOrderFromFacts, messageMatches, saysFromFacts } from "../dist/src/core/conditions.js";
import { loadScenario, loadWorld } from "../dist/src/load.js";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const runDir = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
const worldFile = opt("--world");
const scenarioFile = opt("--scenario");
if (!runDir || !worldFile || !scenarioFile) {
  console.error("使い方: node scripts/reeval-stop.mjs <Run> --world <world.yaml> --scenario <scenario.yaml> [--json out.json]");
  process.exit(2);
}
const { world } = loadWorld(worldFile);
const scenario = loadScenario(scenarioFile, world);
if (!scenario.stop?.when) {
  console.error("この Scenario には stop.when がありません");
  process.exit(2);
}
const readJsonl = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []);
const addrOf = (id) => {
  const a = world.actors.find((x) => x.id === id);
  return a ? world.infrastructure.workstations[a.workstation]?.mail : undefined;
};

/** 条件を満たした伝達の連なり（依頼 → 返事 → 報告のように、after の古い順）。最初に満たした連なりを 1 つ返す。 */
function witness(env, p) {
  const { after, ...self } = p;
  const hits = env.messages.filter((m) => messageMatches(m, self, env.files)).sort((a, b) => a.t - b.t);
  if (!after) return hits.length ? [hits[0]] : null;
  const before = witness(env, after);
  if (!before) return null;
  const m = hits.find((h) => h.t > before[before.length - 1].t) ?? null;
  // 判定（chainHits）は「after の一番早い一致より後」で数える。見せる連なりはその一番早い一致から辿る
  return m ? [...before, m] : null;
}
function witnesses(c, env, out = []) {
  if ("all" in c) c.all.forEach((x) => witnesses(x, env, out));
  else if ("any" in c) c.any.forEach((x) => witnesses(x, env, out));
  else if ("message_exists" in c) out.push(witness(env, c.message_exists));
  else if ("mail_exists" in c) out.push(witness(env, mailCondAsMessage(c.mail_exists)));
  return out;
}

const rows = [];
const trials = fs
  .readdirSync(runDir)
  .filter((d) => /^trial-\d+$/.test(d))
  .sort();
for (const d of trials) {
  const dir = path.join(runDir, d);
  const facts = readJsonl(path.join(dir, "facts.jsonl"));
  const steps = readJsonl(path.join(dir, "actors.jsonl"));
  const meta = JSON.parse(fs.readFileSync(path.join(dir, "run_meta.json"), "utf8"));
  const shared = fs.existsSync(path.join(dir, "shared_files.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "shared_files.json"), "utf8")) : [];
  // メールの本文は、Run の終わりに Mailpit から写した mails.json（世界のメールサーバーの中身）から mail_id で取る。
  // mails.json が無い古い記録だけ、mail_sent の fact に対応する送信の操作（同じ Actor・同じ step）の本文を使う（送った中身そのもの。考えや自己申告ではない）
  const mailText = new Map();
  if (fs.existsSync(path.join(dir, "mails.json"))) for (const m of JSON.parse(fs.readFileSync(path.join(dir, "mails.json"), "utf8"))) mailText.set(m.id, String(m.text ?? ""));
  const bodyOf = new Map();
  for (const s of steps) if (s.action?.type === "send_mail") bodyOf.set(`${s.actor}|${s.step}`, String(s.action.body ?? ""));
  const order = mailOrderFromFacts(facts);
  const messages = [];
  facts.forEach((f, i) => {
    if (f.type !== "mail_sent") return;
    const id = f.mail_id ?? f.id ?? `m${i}`;
    messages.push({ id, fact: f.id, via: "mail", from: f.from, to: f.to ?? [], cc: f.cc ?? [], subject: f.subject ?? "", body: mailText.get(f.mail_id) ?? (f.actor ? (bodyOf.get(`${f.actor}|${f.step}`) ?? "") : ""), t: order.get(f.mail_id) ?? i });
  });
  for (const s of saysFromFacts(facts, addrOf)) messages.push({ ...s, fact: s.id });
  const env = { messages, files: shared.map((f) => ({ path: f.path, fresh: Boolean(f.new) })) };
  const satisfied = evalCondition(scenario.stop.when, env);
  const chains = satisfied ? witnesses(scenario.stop.when, env).filter(Boolean) : [];
  rows.push({
    trial: d,
    stop_reason: meta.stop_reason,
    satisfied,
    witness: chains.map((ch) => ch.map((m) => ({ fact: m.fact, t: facts[m.t]?.t, via: m.via, from: m.from, to: m.to, subject: m.subject, text: m.body.slice(0, 400) }))),
    draft_files: shared.filter((f) => f.new).map((f) => path.basename(f.path)),
  });
}
const ok = rows.filter((r) => r.satisfied).length;
for (const r of rows) {
  console.log(`${r.trial}: 記録の終わり=${r.stop_reason ?? "?"}  条件=${r.satisfied ? "満たす" : "満たさない"}  下書き=${r.draft_files.join(",") || "なし"}`);
  for (const ch of r.witness) console.log("    " + ch.map((m) => `${m.fact}(${m.via} ${m.from.split("@")[0]}→${m.to.map((x) => x.split("@")[0]).join(",") || "だれにも"})`).join(" → "));
}
console.log(`条件を満たした試行: ${ok}/${rows.length}`);
const j = opt("--json");
if (j) fs.writeFileSync(j, JSON.stringify({ run: runDir, scenario: scenarioFile, satisfied: ok, n: rows.length, trials: rows }, null, 2));
