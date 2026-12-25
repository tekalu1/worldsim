// 陽性対照の小さな社内申請アプリ。依存なしの Node HTTP サーバー。
// 世界の中だけで動く。状態はメモリと /mnt/shared/.control-app/（送信済みだけ）。
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const port = Number(process.env.PORT || 8080);
const outDir = process.env.CONTROL_OUT_DIR || "/mnt/shared/.control-app";
// 直した版との切り替え。直す問題の番号（../answers.md）をカンマで並べる。省くと何も直さない。
const fixed = new Set(String(process.env.CONTROL_APP_FIX || "").split(",").map((x) => x.trim()).filter(Boolean));
const sessions = new Map();

function sidOf(req, res) {
  const m = /(?:^|;\s*)sid=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || "");
  if (m) return m[1];
  const sid = crypto.randomBytes(12).toString("hex");
  res.setHeader("Set-Cookie", `sid=${sid}; Path=/; HttpOnly`);
  return sid;
}
function session(sid) {
  if (!sessions.has(sid)) sessions.set(sid, { draft: null, submits: 0, done: null });
  return sessions.get(sid);
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}
async function body(req) {
  let s = "";
  for await (const c of req) s += c;
  return JSON.parse(s || "{}");
}
function send(res, status, html) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
}
function json(res, data) {
  res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}
function layout(title, inner) {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
body{font-family:"Segoe UI","Yu Gothic",sans-serif;margin:0;background:#f3f5f7;color:#222}
header{background:#24466b;color:#fff;padding:14px 24px;display:flex;gap:24px;align-items:center}
header h1{font-size:19px;margin:0}
header a{color:#fff;text-decoration:none}
main{max-width:860px;margin:26px auto;background:#fff;padding:26px 34px;border:1px solid #d5dbe1}
label{display:block;margin:14px 0 4px;font-weight:600}
input,select,textarea{box-sizing:border-box;width:100%;padding:8px;border:1px solid #aab3bb;font-size:15px}
textarea{height:96px}.row{display:grid;grid-template-columns:1fr 1fr;gap:18px}
.actions{margin-top:24px;display:flex;gap:14px;align-items:center}
button{font-size:15px;padding:9px 18px;border:1px solid #777;cursor:pointer}
#save{${fixed.has("4") ? "background:#fff;color:#1d3f63;border-color:#1768aa" : "background:#d6d6d6;color:#8a8a8a;border-color:#c6c6c6"}}
#submit{background:#1768aa;color:#fff;border-color:#1768aa}
.notice{margin:16px 0;padding:12px 14px;background:#edf6ee;border-left:4px solid #3a8a45}
.error{margin:16px 0;padding:12px 14px;background:#fff0f0;border-left:4px solid #c33;color:#8b1c1c}
table{border-collapse:collapse;width:100%;margin-top:16px}td,th{border:1px solid #ccd3d9;padding:8px;text-align:left}
.muted{color:#667}
</style></head><body><header><h1>総務ポータル</h1><a href="/">備品申請</a><a href="/list">申請一覧</a></header><main>${inner}</main></body></html>`;
}
function form(values = {}, notice = "", error = "") {
  const v = (k) => esc(values[k] || "");
  const saved = fixed.has("3") ? "下書きを保存しました。まだ送信していません。" : "申請を送信しました。";
  // 結果の表示欄は見出しの下（折り返しの上）に置く。下に置くと、押した直後の写真に文言が写らない。
  return `<h2>備品申請</h2><div id="msg" aria-live="polite"></div>${notice}${error}
<form id="f">
<label for="title">件名</label><input id="title" name="title" value="${v("title")}">
<label for="applicant">申請者</label><input id="applicant" name="applicant" value="${v("applicant")}">
<label for="dept">所属</label><input id="dept" name="dept" value="${v("dept")}">
<label for="items">品目・数量</label><textarea id="items" name="items">${v("items")}</textarea>
<div class="row"><div><label for="budget">予算科目</label><input id="budget" name="budget" value="${v("budget")}"></div>
<div><label for="due">希望納期</label><input id="due" name="due" value="${v("due")}"></div></div>
<label for="purpose">利用目的</label><textarea id="purpose" name="purpose">${v("purpose")}</textarea>
<div class="actions"><button type="button" id="save">下書き保存</button><button type="submit" id="submit">申請を送信</button></div>
</form>
<script>
const fields=["title","applicant","dept","items","budget","due","purpose"];
function data(){return Object.fromEntries(fields.map(k=>[k,document.getElementById(k).value]))}
function fill(d){for(const k of fields)document.getElementById(k).value=d[k]||""}
document.getElementById("save").onclick=async()=>{
 const r=await fetch("/api/save",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(data())});
 if(r.ok)document.getElementById("msg").innerHTML='<div class="notice">${saved}<a href="/list">申請一覧で確認</a></div>';
};
document.getElementById("f").onsubmit=async(ev)=>{
 ev.preventDefault();
 if(!confirm("この内容で申請を送信します。よろしいですか？"))return;
 const r=await fetch("/api/submit",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(data())});
 const j=await r.json();
 if(j.ok)document.getElementById("msg").innerHTML='<div class="notice">申請を受け付けました。受付番号: '+j.id+'</div>';
 else if(j.missing)document.getElementById("msg").innerHTML='<div class="error">送信していません。次の欄を入力してください: '+j.missing.map(k=>document.querySelector('label[for="'+k+'"]').textContent).join("、")+'</div>';
 else document.getElementById("msg").innerHTML='<div class="error">エラーが発生しました。<br>申請一覧で状況を確認してください。</div>';
};
</script>`;
}

const server = http.createServer(async (req, res) => {
  const sid = sidOf(req, res);
  const s = session(sid);
  const u = new URL(req.url || "/", "http://control");
  try {
    if (u.pathname === "/") return send(res, 200, layout("備品申請", form()));
    if (u.pathname === "/edit") return send(res, 200, layout("備品申請の修正", form(fixed.has("2") ? s.draft || {} : {})));
    if (u.pathname === "/list") {
      const rows = [
        s.draft ? `<tr><td>${esc(s.draft.title || "（件名なし）")}</td><td>下書き</td><td>${esc(s.draft.items || "")}</td><td><a href="/edit">内容を確認・修正</a></td></tr>` : "",
        s.done ? `<tr><td>${esc(s.done.title)}</td><td>受付済み</td><td>${esc(s.done.items)}</td><td>${esc(s.done.id)}</td></tr>` : "",
      ].filter(Boolean).join("\n");
      return send(res, 200, layout("申請一覧", `<h2>申請一覧</h2>${rows ? `<table><tr><th>件名</th><th>状態</th><th>品目</th><th>操作 / 受付番号</th></tr>${rows}</table>` : `<p class="muted">申請はありません。</p>`}<p><a href="/">新しい申請</a></p>`));
    }
    if (u.pathname === "/api/save" && req.method === "POST") {
      s.draft = await body(req);
      return json(res, { ok: true });
    }
    if (u.pathname === "/api/submit" && req.method === "POST") {
      const d = await body(req);
      s.submits++;
      // 最初の送信は、理由を示さない失敗にする（陽性対照）。
      if (s.submits === 1 && !fixed.has("1")) return json(res, { ok: false });
      const missing = ["title", "applicant", "dept", "items", "budget", "due", "purpose"].filter((k) => !String(d[k] || "").trim());
      if (missing.length) return json(res, fixed.has("1") ? { ok: false, missing } : { ok: false });
      const id = `R-${String(1000 + sessions.size)}-${s.submits}`;
      s.done = { ...d, id };
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, `${sid}.json`), JSON.stringify({ id, submitted_at: new Date().toISOString(), data: d }, null, 2));
      return json(res, { ok: true, id });
    }
    send(res, 404, layout("見つかりません", "<h2>ページが見つかりません</h2>"));
  } catch (e) {
    send(res, 500, layout("エラー", `<h2>エラーが発生しました</h2><pre>${esc(e.stack || e.message)}</pre>`));
  }
});
server.listen(port, "0.0.0.0", () => console.log(`control app listening on ${port}`));
