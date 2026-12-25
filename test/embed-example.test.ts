// 見本（examples/expense）: サーバーを台本で起こして結果を受け取り、画面のプログラムで表示まで作る。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import vm from "node:vm";

const DIR = path.resolve(import.meta.dirname, "../../examples/expense");

/** 画面の部品の代わり。表示の文字をたどれるだけ。 */
class Node {
  children: unknown[] = [];
  textContent = "";
  append(...c: unknown[]) {
    this.children.push(...c);
  }
  replaceChildren(...c: unknown[]) {
    this.children = c;
  }
  addEventListener() {}
}
const textOf = (n: unknown): string => (n instanceof Node ? [n.textContent, ...n.children.map(textOf)].join(" ") : String(n));

function loadPage() {
  const nodes = new Map<string, Node>();
  const find = (s: string) => nodes.get(s) ?? nodes.set(s, new Node()).get(s)!;
  const script = /<script>([\s\S]*)<\/script>/.exec(fs.readFileSync(path.join(DIR, "index.html"), "utf8"))![1];
  const page: any = { Node, document: { querySelector: find, createElement: () => new Node() }, fetch: () => new Promise(() => {}) };
  vm.runInNewContext(`${script}\n;globalThis.page = { render, progress, useAi: (v) => { usesAi = v; } };`, page);
  return { ...page.page, find } as { render(data: unknown): void; progress(side: string, p: unknown): void; useAi(v: boolean): void; find(s: string): Node };
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

test("見本の経費アプリ: 一覧にも知らせにも、領収書番号（無ければ「なし」）が出る", async () => {
  const { createExpenseApp } = await import(pathToFileURL(path.join(DIR, "app.mjs")).href);
  const app = createExpenseApp({ approvalOver: 0, receiptOver: 10000 });
  const act = (name: string) => app.actions.find((a: { name: string }) => a.name === name);
  const mails: string[] = [];
  const ctx = { actor: { id: "sato", name: "佐藤" }, time: "09:00", notify: async (_to: string, _subject: string, body: string) => void mails.push(body) };
  await act("submit_expense").run({ amount: 18000, purpose: "宿泊費", receipt_no: "R-0413" }, ctx);
  await act("submit_expense").run({ amount: 800, purpose: "文房具" }, ctx);
  const [hotel, stationery] = String(await act("list_claims").run({}, ctx)).split("\n");
  for (const text of [hotel, mails[0]]) assert.match(text, /領収書番号: R-0413/);
  for (const text of [stationery, mails[1]]) assert.match(text, /領収書番号: なし（10,000円以下は不要）/);
});

test("見本の経費アプリ: 承認した人と時刻が、経理への知らせと一覧に残り、支払いの後も消えない", async () => {
  const { createExpenseApp } = await import(pathToFileURL(path.join(DIR, "app.mjs")).href);
  const app = createExpenseApp({ approvalOver: 5000, receiptOver: 10000 });
  const act = (name: string) => app.actions.find((a: { name: string }) => a.name === name);
  const mails: string[] = [];
  const as = (id: string, name: string, time: string) => ({ actor: { id, name }, time, notify: async (_to: string, _subject: string, body: string) => void mails.push(body) });
  await act("submit_expense").run({ amount: 8000, purpose: "備品" }, as("sato", "佐藤", "09:00"));
  await act("submit_expense").run({ amount: 800, purpose: "文房具" }, as("sato", "佐藤", "09:01"));
  await act("approve").run({ id: "C1" }, as("suzuki", "鈴木", "09:05"));
  assert.match(mails.at(-1)!, /鈴木が 09:05 に承認/);
  await act("pay").run({ id: "C1" }, as("tanaka", "田中", "09:10"));
  const [approved, noApproval] = String(await act("list_claims").run({}, as("sato", "佐藤", "09:11"))).split("\n");
  for (const text of [approved, mails.at(-1)!]) assert.match(text, /支払い済み.*鈴木が 09:05 に承認/);
  assert.match(noApproval, /承認は不要/);
});

test("見本: 台本で前後を比べた結果が返り、画面が最後まで作れる", async () => {
  const port = await freePort();
  const server = spawn(process.execPath, [path.join(DIR, "server.mjs")], { env: { ...process.env, PORT: String(port), DEMO: "1" }, stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise<void>((resolve, reject) => {
      server.stdout.once("data", () => resolve());
      server.once("exit", (code) => reject(new Error(`サーバーが終わった: ${code}`)));
    });
    const url = `http://127.0.0.1:${port}/api/try`;
    const body = JSON.stringify({ current: { approvalOver: 0, receiptOver: 10000 }, proposed: { approvalOver: 5000, receiptOver: 500 } });
    // ほかのサイトの画面から呼べる形（preflight の要らない形）は受けない
    assert.equal((await fetch(url, { method: "POST", headers: { "content-type": "text/plain" }, body })).status, 404);
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
    const messages = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    const result = messages.at(-1);
    assert.equal(result.type, "result", JSON.stringify(result));
    // 1 回ずつなので、違いが出ても言い切らない
    assert.deepEqual(result.comparison.goals.map((g: any) => [g.change, g.verdict]), [[-1, "unclear"], [0, "unclear"], [0, "unclear"]]);
    assert.ok(!("files" in result.current.result));

    const page = loadPage();
    for (const m of messages.slice(0, -1)) page.progress(m.side, m.progress);
    page.render(result);
    const shown = textOf(page.find("#result"));
    for (const want of ["まだ分からない（あと", "経費を申請 amount=800", "領収書番号が必要です", "仕事を終える", "台本の見本では動きません"]) assert.ok(shown.includes(want), want);

    // 本物の AI のときの表示（困りごとと費用）
    page.useAi(true);
    const issue = { title: "領収書が無いと申請できない", examples: [{ observed: "断られた" }] };
    result.proposed.result.judge = { status: "done" };
    result.current.result.judge = { status: "failed", message: "返事が読めない" };
    result.proposed.result.issues = [issue];
    result.comparison = { ...result.comparison, issuesCompared: true, issues: [{ status: "new", title: issue.title }] };
    page.render(result);
    const ai = textOf(page.find("#result"));
    for (const want of ["新しく起きる", issue.title, "評価ができませんでした", "かかった費用"]) assert.ok(ai.includes(want), want);
  } finally {
    server.kill();
  }
});
