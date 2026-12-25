// デスクトップ Workstation の GUI を、LLM 抜きで操作して確かめる（scripted）。
// 使い方: npm run build && node scripts/gui-probe.mjs [--keep] [--reuse] [--out runs/gui-probe]
//   .ods を Calc で開く → 「モニターアーム」の単価のセルを 5800 に直す → 保存 → 共有フォルダーのファイルが変わり、
//   LibreOffice で読み直した値が変わったことを確かめる。
//   --keep  終了後もコンテナを残す（調べ物用） / --reuse  すでに上がっているコンテナを使う（up と image のビルドを飛ばす）
// 結果は <out>/gui_probe.json と screenshots/ に残る。終了コードは、確かめが全部通れば 0。
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadWorld, resolveWorld } from "../dist/src/load.js";
import { gitResolveRef, Infra } from "../dist/src/infra/infra.js";

const args = process.argv.slice(2);
const keep = args.includes("--keep");
const reuse = args.includes("--reuse");
const out = path.resolve(args.includes("--out") ? args[args.indexOf("--out") + 1] : "runs/gui-probe");
fs.mkdirSync(path.join(out, "screenshots"), { recursive: true });

const { world, baseDir } = loadWorld("worlds/pleiad_team_desktop.yaml");
const rw = resolveWorld(world, baseDir, gitResolveRef);
const infra = new Infra(rw, "gui-probe", out);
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
let n = 0;
async function call(op, a = {}, timeout = 120000) {
  const r = await infra.rpc("ws-tanaka").call(op, a, timeout);
  n++;
  if (r.ok && r.result?.screenshot_b64) {
    fs.writeFileSync(path.join(out, "screenshots", `${String(n).padStart(2, "0")}-${op.replace(".", "_")}.jpg`), Buffer.from(r.result.screenshot_b64, "base64"));
    delete r.result.screenshot_b64;
  }
  note(`${op} ${JSON.stringify(a).slice(0, 120)} -> ${r.ok ? "ok" : "ERR " + r.error?.code + " " + r.error?.message} (${r.ms}ms)`);
  return r;
}
const files = async () => {
  const l = await infra.rpc("ws-tanaka").call("sys.files_list", { dir: "/mnt/shared" });
  return Object.fromEntries((l.result?.files ?? []).map((f) => [f.path, { size: f.size, mtime: f.mtime }]));
};
const refOf = (snapshot, cell) => new RegExp(`cell ${cell} .*\\[ref=(a\\d+)\\]`).exec(snapshot)?.[1];

const result = { steps: [] };
try {
  if (!reuse) {
    await infra.prepareImages(note);
    infra.writeCompose();
    await infra.up();
    note(`up: ${JSON.stringify(infra.timings)}`);
  }

  const before = await files();
  let r = await call("gui.open", { target: "/mnt/shared/supplies_october.ods" });
  check("開く（窓が出る）", Boolean(r.ok && r.result?.windows?.some((w) => /supplies_october/.test(w.title))), JSON.stringify(r.result?.windows));

  r = await call("gui.look", {});
  fs.writeFileSync(path.join(out, "look-1.txt"), r.result?.snapshot ?? JSON.stringify(r.error));
  const snap1 = r.result?.snapshot ?? "";
  check("look: 件数が小さく収まる", Boolean(r.ok && r.result.count < 160), `count=${r.result?.count} bytes=${snap1.length}`);
  check("look: シートの値が読める（C3=4800）", /cell C3 "4800"/.test(snap1), "");

  // ref は直近の look にだけ有効。範囲の look → その ref でクリック、の順にする
  r = await call("gui.look", { query: "A1:D8" });
  fs.writeFileSync(path.join(out, "look-range.txt"), r.result?.snapshot ?? JSON.stringify(r.error));
  check("look(範囲): 返る", Boolean(r.ok), "");
  const c3 = refOf(r.result?.snapshot ?? "", "C3");
  check("look(範囲): C3 にクリックできる ref がある", Boolean(c3), String(c3));

  if (c3) {
    r = await call("gui.click", { ref: c3 });
    check("click C3", r.ok, "");
    // 同じ場所をもう一度押す（ポインターが既にそこにあるとき、xdotool mousemove --sync は動きの完了を待ち続けて失敗した）
    r = await call("gui.look", { query: "A1:D8" });
    const c3b = refOf(r.result?.snapshot ?? "", "C3");
    r = await call("gui.click", { ref: c3b });
    check("click C3（同じ場所をもう一度）", r.ok, r.ok ? "" : JSON.stringify(r.error));
    r = await call("gui.type", { text: "5800" });
    check("type", r.ok, "");
    r = await call("gui.key", { key: "Enter" });
    check("key Enter", r.ok, "");
  }
  r = await call("gui.look", { query: "A1:D8" });
  const snap2 = r.result?.snapshot ?? "";
  fs.writeFileSync(path.join(out, "look-after-edit.txt"), snap2);
  check("セルが 5800 になった（C3）", /cell C3 "5800"/.test(snap2), "");
  check("合計が 51220 になった（D7）", /cell D7 "51220"/.test(snap2), (/cell D7 [^\n]*/.exec(snap2) ?? [""])[0]);

  r = await call("gui.save", {});
  check("save", r.ok, "");
  const after = await files();
  const f0 = before["/mnt/shared/supplies_october.ods"];
  const f1 = after["/mnt/shared/supplies_october.ods"];
  check("共有フォルダーのファイルが変わった（mtime か size）", Boolean(f0 && f1 && (f0.mtime !== f1.mtime || f0.size !== f1.size)), `${JSON.stringify(f0)} -> ${JSON.stringify(f1)}`);
  // 保存したファイルの中身を、LibreOffice を介さず（zip を直接）読んで確かめる
  const py = "import zipfile,re;x=zipfile.ZipFile('/mnt/shared/supplies_october.ods').read('content.xml').decode();print('5800' in x, '4800' in x, '51220' in x)";
  const rz = await new Promise((resolve) =>
    execFile("docker", ["exec", infra.container("ws-tanaka"), "python3", "-c", py], { encoding: "utf8" }, (err, stdout) => resolve((stdout ?? "").trim())),
  );
  check("保存したファイルの中に 5800 と 51220 があり、4800 が無い", rz === "True False True", rz);
  check("ロックファイル（.~lock）が残らない", !Object.keys(after).some((p) => /\.~lock/.test(p)), Object.keys(after).join(","));

  // モーダルの窓（名前を付けて保存）: 手前の窓を先に出し、後ろの窓の部品には番号を付けない。後ろの古い番号は押さない
  r = await call("gui.look", { query: "A1:D8" });
  const staleC3 = refOf(r.result?.snapshot ?? "", "C3");
  r = await call("gui.key", { key: "ctrl+shift+s" });
  await new Promise((res) => setTimeout(res, 2500));
  r = await call("gui.look", {});
  const snapM = r.result?.snapshot ?? "";
  fs.writeFileSync(path.join(out, "look-modal.txt"), snapM);
  result.modal_windows = r.result?.windows;
  check("モーダル: 手前の窓の知らせが先頭に出る", /^［.*の窓が手前に開いています。同じアプリの後ろの窓は、押したり入力したりできません］/.test(snapM), snapM.split("\n")[0]);
  const backPart = snapM.includes("［ここから後ろの窓") ? snapM.slice(snapM.indexOf("［ここから後ろの窓")) : "";
  check("モーダル: 後ろの窓が出ていて、番号が付いていない", Boolean(backPart) && !/\[ref=a\d+\]/.test(backPart), `${backPart.length} 文字`);
  // 番号は look のたびに振り直すので、古い番号は手前の窓の別の部品を指しうる。範囲の look でも、後ろのセルには番号が付かないことを見る
  r = await call("gui.look", { query: "A1:D8" });
  const snapMR = r.result?.snapshot ?? "";
  fs.writeFileSync(path.join(out, "look-modal-range.txt"), snapMR);
  check("モーダル: 範囲の look でも、後ろのセルは見えるが番号が付かない", /cell C3 "5800"/.test(snapMR) && !refOf(snapMR, "C3"), `${staleC3} -> ${refOf(snapMR, "C3")}`);
  r = await call("gui.key", { key: "Escape" });
  check("モーダル: キーは手前の窓に届く（action_note）", Boolean(r.ok && /の窓で Escape を押しました/.test(r.result?.action_note ?? "")), r.result?.action_note ?? "");
  result.before = before;
  result.after = after;
} catch (e) {
  note("ERROR: " + (e.stack ?? e));
  result.error = String(e.stack ?? e);
  check("例外なし", false, String(e.message ?? e));
} finally {
  fs.writeFileSync(path.join(out, "gui_probe.json"), JSON.stringify({ ...result, checks, log }, null, 2));
  if (!keep && !reuse) await infra.down(true);
  else {
    await infra.closeRpcs();
    note(`kept: ${infra.project}`);
  }
}
process.exit(checks.length && checks.every((c) => c.ok) ? 0 : 1);
