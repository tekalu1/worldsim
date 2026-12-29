// studio/studio.css の規則の検査（Phase 2a）。違反が 1 つでもあれば終了コード 1。
// 規則（承認済みモックの xirius トークンに合わせる）:
//  - border: は罫線（グリッドの線）以外に使わない。使ってよいのは、下の ALLOW_BORDER に理由つきで書いたセレクタだけ
//  - linear-gradient / radial-gradient / conic-gradient は使わない
//  - 色付きの rgba( は使わない（影用の黒・白の rgba(0,0,0,..) rgba(255,255,255,..) は色付きではない）
//  - 丸い点（border-radius:50% の小さな塗り・色の点）は使わない。状態は線画アイコンの色だけで示す
//  - var(--x) で使うトークンは、どこかで定義されている
// 使い方: node scripts/check-studio-css.mjs [css ファイル]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] ? path.resolve(process.argv[2]) : path.join(HERE, "..", "studio", "studio.css");
const css = fs.readFileSync(file, "utf8");

// border: を使ってよいセレクタ（グリッドの罫線）。ここに足すときは理由を書く。
const ALLOW_BORDER = [
  { re: /^\.(tl-body|lane|ruler|th|heads)\b/, why: "タイムラインのグリッドの線" },
];

/** コメントを空白に置き換える（行番号を保つ）。 */
const stripped = css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));

/** ルールを { selector, body, line } に分ける（@media などの入れ子も中まで読む）。 */
function rules(text) {
  const out = [];
  let i = 0;
  let line = 1;
  const stack = [];
  let buf = "";
  let bufLine = 1;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") line++;
    if (ch === "{") {
      stack.push({ sel: buf.trim(), line: bufLine, body: "" });
      buf = "";
      bufLine = line;
    } else if (ch === "}") {
      const top = stack.pop();
      if (top) {
        if (top.body.trim() || !top.sel.startsWith("@")) out.push({ selector: top.sel, body: top.body, line: top.line });
      }
      buf = "";
      bufLine = line;
    } else if (stack.length) {
      stack[stack.length - 1].body += ch;
    } else {
      if (!buf.trim()) bufLine = line;
      buf += ch;
    }
  }
  return out;
}

const problems = [];
const add = (line, selector, msg) => problems.push(`${path.basename(file)}:${line}  ${selector.replace(/\s+/g, " ").slice(0, 70)}  →  ${msg}`);

const defined = new Set();
for (const m of stripped.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)) defined.add(m[1]);

for (const r of rules(stripped)) {
  const decls = r.body.split(";").map((d) => d.trim()).filter(Boolean);
  for (const d of decls) {
    const idx = d.indexOf(":");
    if (idx < 0) continue;
    const prop = d.slice(0, idx).trim().toLowerCase();
    const val = d.slice(idx + 1).trim();
    if (/^border(-(top|right|bottom|left))?$/.test(prop) && !/^(0|none)\b/.test(val)) {
      const sels = r.selector.split(",").map((s) => s.trim());
      const ok = sels.every((s) => ALLOW_BORDER.some((a) => a.re.test(s)));
      if (!ok) add(r.line, r.selector, `border の使用（${d}）。罫線以外には使わない`);
    }
    if (/(linear|radial|conic)-gradient\(/i.test(val)) add(r.line, r.selector, `グラデーション（${d.slice(0, 60)}）`);
    for (const m of val.matchAll(/rgba?\(\s*([^)]*)\)/gi)) {
      const parts = m[1].split(/[\s,\/]+/).filter(Boolean).map((x) => x.replace("%", ""));
      const [rr, gg, bb] = parts;
      const neutral = (rr === "0" && gg === "0" && bb === "0") || (rr === "255" && gg === "255" && bb === "255");
      if (!neutral) add(r.line, r.selector, `色付きの rgba(（${m[0]}）`);
    }
    if (prop === "border-radius" && /(^|\s)50%/.test(val) && !/^\.(av|avatar)\b/.test(r.selector)) {
      add(r.line, r.selector, `丸い形（border-radius:${val}）。丸い点は使わない`);
    }
    if (/^(background|background-color)$/.test(prop) && /(^|\s)50%/.test(val)) add(r.line, r.selector, "background に 50%");
    for (const m of val.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)/g)) if (!defined.has(m[1])) add(r.line, r.selector, `定義されていない ${m[1]}`);
  }
}

// studio.js・intake.js が組み立てる style も同じ規則（インラインの border・gradient・rgba の色）
const js = fs.readFileSync(path.join(path.dirname(file), "studio.js"), "utf8");
const intake = fs.readFileSync(path.join(path.dirname(file), "intake.js"), "utf8");
const html = fs.readFileSync(path.join(path.dirname(file), "index.html"), "utf8");
for (const [name, text] of [["studio.js", js], ["intake.js", intake], ["index.html", html]]) {
  text.split("\n").forEach((l, i) => {
    if (/(linear|radial|conic)-gradient\(/i.test(l)) problems.push(`${name}:${i + 1}  グラデーション`);
    if (/style\s*=\s*["'][^"']*border\s*:/i.test(l) || /\.style\.border/i.test(l)) problems.push(`${name}:${i + 1}  インラインの border`);
    if (/rgba\(\s*(?!0\s*,\s*0\s*,\s*0|255\s*,\s*255\s*,\s*255)\d/i.test(l)) problems.push(`${name}:${i + 1}  色付きの rgba(`);
  });
}

const used = new Set([...stripped.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)/g)].map((m) => m[1]));
console.log(`CSS 規則の検査: ${path.relative(process.cwd(), file)}（${rules(stripped).length} ルール・トークン定義 ${defined.size}・使用 ${used.size}）`);
if (problems.length) {
  console.log(`違反 ${problems.length} 件:`);
  for (const p of problems) console.log("  " + p);
  process.exit(1);
}
console.log("違反 0 件（border・グラデーション・色付き rgba・丸い点・未定義トークン）");
