// 見本のアプリのサーバー。node の標準の部品と worldsim だけ。
// この PC の中だけで待ち受ける。人に公開するなら、ログインと利用者ごとの費用の上限を足す。
import fs from "node:fs";
import http from "node:http";
import { aiFromEnv, tryRules } from "./simulation.mjs";

const PORT = Number(process.env.PORT || 3000);
const ai = aiFromEnv();
const page = fs.readFileSync(new URL("./index.html", import.meta.url));

const amount = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 10_000_000) throw new Error("金額は 0 以上の整数で入れてください");
  return n;
};
const rulesOf = (r) => ({ approvalOver: amount(r?.approvalOver), receiptOver: amount(r?.receiptOver) });

async function readBody(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 10_000) throw new Error("送る中身が大きすぎます");
  }
  return JSON.parse(body);
}

/** 返事は 1 行に 1 つの JSON。画面が接続を切ったら（中止）、試しも止める。 */
async function handleTry(req, res) {
  const stop = new AbortController();
  res.on("close", () => stop.abort());
  let input;
  try {
    const body = await readBody(req);
    input = { current: rulesOf(body.current), proposed: rulesOf(body.proposed) };
  } catch (e) {
    res.writeHead(400, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ type: "error", message: e.message }));
    return;
  }
  res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
  const send = (o) => !res.writableEnded && !res.destroyed && res.write(`${JSON.stringify(o)}\n`);
  try {
    const out = await tryRules({ ...input, ai, signal: stop.signal, onProgress: (side, progress) => send({ type: "progress", side, progress }) });
    // 記録（files）は画面では使わないので送らない
    for (const side of [out.current, out.proposed]) delete side.result.files;
    send({ type: "result", ...out });
  } catch (e) {
    console.error(e);
    send({ type: "error", message: e.message });
  }
  res.end();
}

const server = http.createServer((req, res) => {
  // ほかのサイトの画面から呼ばせない（本物の AI は費用がかかる）
  const host = req.headers.host ?? "";
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return res.writeHead(403).end();
  if (req.method === "GET" && req.url === "/") return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
  if (req.method === "GET" && req.url === "/api/info") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ai: Boolean(ai), maxCostUsd: ai?.maxCostUsd ?? 0 }));
  if (req.method === "POST" && req.url === "/api/try" && req.headers["content-type"] === "application/json") return void handleTry(req, res);
  res.writeHead(404).end();
});

server.on("error", (error) => {
  if (error.code !== "EADDRINUSE") throw error;
  console.error(`ポート ${PORT} は使用中です。環境変数 PORT に別の番号を設定してから npm run example を実行してください。`);
  process.exitCode = 1;
});
server.listen(PORT, "127.0.0.1", () => {
  console.log(`http://127.0.0.1:${PORT} を開いてください`);
  console.log(ai ? `本物の AI を呼びます（1 回の試しで最大 $${ai.maxCostUsd * 2} と少し）。台本にするには DEMO=1` : "AI の鍵が無いので、台本で流れを見ます（費用はかかりません）");
});
