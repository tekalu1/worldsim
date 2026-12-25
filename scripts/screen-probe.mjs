// ブラウザーの Workstation で、本物の Pleiad の最初の画面（手前の窓が開いている）を LLM 抜きで操作し、
// 画面の見え方と操作の返事が人の見え方どおりかを確かめる（Phase 3a）。
// 使い方: npm run build && node scripts/screen-probe.mjs [--out runs/screen-probe]
//   開く → 手前の窓の知らせ・後ろの画面に番号が無いこと → 後ろの入力欄に入れる（INERT）→ 使えないボタン（DISABLED）
//   → Escape → 手前の窓が閉じたこと → 入力欄に入れる（入った・中身が画面に出る）→ 案内の字が消えること
// 結果は <out>/screen_probe.json と snapshots/。終了コードは、確かめが全部通れば 0。
import fs from "node:fs";
import path from "node:path";
import { loadWorld, resolveWorld } from "../dist/src/load.js";
import { gitResolveRef, Infra } from "../dist/src/infra/infra.js";

const args = process.argv.slice(2);
const out = path.resolve(args.includes("--out") ? args[args.indexOf("--out") + 1] : "runs/screen-probe");
fs.mkdirSync(path.join(out, "snapshots"), { recursive: true });

const { world, baseDir } = loadWorld("worlds/pleiad_team.yaml");
const rw = resolveWorld(world, baseDir, gitResolveRef);
const infra = new Infra(rw, path.basename(out), out);
const log = [];
const checks = [];
const note = (m) => {
  console.log(m);
  log.push(m);
};
const check = (name, ok, detail = "") => {
  checks.push({ name, ok, detail });
  note(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`);
};
const mask = (s) => String(s ?? "").replace(/token=[^\s&"')]+/g, "token=***");
let n = 0;
async function call(op, a = {}, timeout = 60000) {
  const r = await infra.rpc("ws-tanaka").call(op, { ...a, screenshot: false }, timeout);
  n++;
  if (r.ok && r.result?.snapshot) fs.writeFileSync(path.join(out, "snapshots", `${String(n).padStart(2, "0")}-${op.replace(".", "_")}.txt`), mask(r.result.snapshot));
  note(`${op} ${mask(JSON.stringify({ ...a, text: a.text ? `${String(a.text).slice(0, 20)}…` : undefined })).slice(0, 120)} -> ${r.ok ? `ok ${r.result?.action_note ?? ""}` : `ERR ${r.error?.code} ${r.error?.message}`}`);
  return r;
}
const refOf = (snap, re) => {
  const line = snap.split("\n").find((l) => re.test(l));
  return line ? /\[ref=((?:f\d+)?e\d+)\]/.exec(line)?.[1] : undefined;
};

const result = {};
try {
  await infra.prepareImages(note);
  infra.writeCompose();
  await infra.up();
  const url = infra.pleiadUrl();

  let r = await call("browser.goto", { url });
  let snap = r.result?.snapshot ?? "";
  check("手前の窓の知らせが出る", /［画面の手前に「Pleiad へようこそ」の窓が開いています。後ろの画面は.*押したり入力したりできません］/.test(snap), snap.split("\n").find((l) => l.startsWith("［画面の手前")) ?? "");
  const back = snap.includes("［ここから後ろの画面") ? snap.slice(snap.indexOf("［ここから後ろの画面")) : "";
  check("後ろの画面が出ていて、番号が付いていない", Boolean(back) && !/\[ref=/.test(back), `${back.length} 文字`);
  check("答え・ヒントの言葉を足していない", !/閉じて|してください/.test(snap.split("\n").filter((l) => l.startsWith("［")).join("\n")), "");

  // 後ろの画面には番号が付かないので、Actor が後ろの入力欄を指す道は無い
  // （Phase 2c の trial-05 では番号が付いていて、この欄への入力が「操作しました。」で返り、何も入っていなかった。
  //   手前の窓の後ろの欄に入れると INERT になることは test/screen.test.ts で確かめる）
  // 手前の窓の中の部品
  const startRef = refOf(snap, /button "会話を始める"/);
  if (startRef) {
    r = await call("browser.click", { ref: startRef });
    check("使えないボタンは「使えない状態」と返る（DISABLED）", !r.ok && r.error?.code === "DISABLED", r.error?.message ?? "");
  }
  r = await call("browser.press", { key: "Escape" });
  snap = r.result?.snapshot ?? "";
  check("キーの返事に、どこで押したかが出る", Boolean(r.ok && /Escape を押しました/.test(r.result?.action_note ?? "")), r.result?.action_note ?? "");
  const closed = !snap.includes("［画面の手前に");
  result.escape_closed = closed;
  note(`Escape で手前の窓が${closed ? "閉じた" : "閉じなかった"}`);

  if (closed) {
    const box = refOf(snap, /textbox "メッセージ"/);
    check("入力欄に番号が付く", Boolean(box), String(box));
    check("空の欄の案内は「案内」とわかる形で出る", /\/placeholder（空の欄に薄い字で出ている案内）: Ctrl\+Enter で送信/.test(snap), "");
    r = await call("browser.fill", { ref: box, text: "来週の定例会議の案内文の下書きを作ってください。" });
    snap = r.result?.snapshot ?? "";
    check("入力欄に入った（返事が事実どおり）", Boolean(r.ok && /「.*」の欄に入れました。$/.test(r.result?.action_note ?? "")), r.result?.action_note ?? JSON.stringify(r.error));
    check("入れた中身が画面に出て、案内の字は消える", /- text: "来週の定例会議の案内文の下書きを作ってください。"/.test(snap) && !/\/placeholder.*Ctrl\+Enter で送信/.test(snap), "");
  } else {
    const box = refOf(back, /textbox "メッセージ"/);
    check("（手前の窓が閉じなかった）後ろの入力欄には番号が無い", !box, String(box));
  }
} catch (e) {
  note("ERROR: " + (e.stack ?? e));
  result.error = String(e.stack ?? e);
  check("例外なし", false, String(e.message ?? e));
} finally {
  fs.writeFileSync(path.join(out, "screen_probe.json"), JSON.stringify({ ...result, checks, log }, null, 2));
  await infra.down(true);
}
process.exit(checks.length && checks.every((c) => c.ok) ? 0 : 1);
