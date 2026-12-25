// AI バックエンドの代役（Phase 1 §1-2）。
// Pleiad 本体（World の repo）は変えない。WorldSim の .cache/ に展開した写しにだけ、決まった差し替えを当てる。
// 変えるのは「AI の素性の表示（名前・説明・ログインの名前・既定のモデルの注記）」と「返事の出どころ」だけ。ほかの画面・流れは触らない。
// 返事の出どころ:
//   relay  … Pleiad の中の小さな中継（127.0.0.1 だけで待つ）が、docker exec の標準入出力でホストへ依頼を渡し、
//            ホストがオーケストレーターの LLM（Actor と同じ口）で返事を作る。対象アプリと Workstation の外へは出ない。
//   canned … World YAML に書いた決まり文句で返す（LLM を呼べないとき・費用を 0 にしたいときの退避）。
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

export const AiStandInSchema = z.object({
  mode: z.enum(["relay", "canned"]).default("relay"),
  /** エージェントの名前（一覧・設定に出る）。 */
  label: z.string().min(1),
  /** 短い名前（帯やチップに出る）。 */
  short_label: z.string().min(1).optional(),
  /** エージェントの説明・ログインの状態の注記。 */
  description: z.string().min(1),
  /** ログインしたときに出るアカウント名。 */
  account: z.string().min(1),
  /** 「既定に従う」のモデルの注記。 */
  default_model_note: z.string().min(1).default("おすすめ"),
  /** relay のとき返事を作るモデル。 */
  model: z.string().default("haiku"),
  /** relay のとき、AI の振る舞いの補足（社内向けの性格づけ。摩擦の答えは書かない）。 */
  persona: z.string().optional(),
  /** canned のときの返事。match は正規表現（最初に当たったもの）。 */
  canned: z.array(z.object({ match: z.string(), reply: z.string() })).default([]),
  canned_default: z.string().default("承知しました。もう少し詳しく教えてください。"),
});
export type AiStandIn = z.infer<typeof AiStandInSchema>;

export const RELAY_PORT = 8089;
export const RELAY_FILE = "core/worldsim-relay.mjs";
export const SETUP_FILE = "core/worldsim-setup.mjs";

interface Patch {
  file: string;
  find: string;
  replace: string;
  /** 当たる数（違えば止める。Pleiad の版が変わって当て所が消えたら気づくため）。 */
  count: number;
}

const js = (s: string) => JSON.stringify(s);

export function standInPatches(si: AiStandIn): Patch[] {
  return [
    { file: "core/backends/fake.mjs", find: `label: "Fake (test)",`, replace: `label: ${js(si.label)},`, count: 1 },
    { file: "core/backends/fake.mjs", find: `description: "テスト用のダミー。LLM は呼ばない",`, replace: `description: ${js(si.description)},`, count: 1 },
    { file: "core/backends/fake.mjs", find: `detail: "テスト用のダミー"`, replace: `detail: ${js(si.description)}`, count: 2 },
    { file: "core/backends/fake.mjs", find: `auth.account = "tester";`, replace: `auth.account = ${js(si.account)};`, count: 1 },
    { file: "core/backends/fake.mjs", find: `note: "テスト用の既定"`, replace: `note: ${js(si.default_model_note)}`, count: 1 },
    // 利用者の発言は、台本（echo:・fail・slow・limit などの接頭辞で試験用の動きをする）として読まない。
    // Pleiad の審査モードと同じ「plain」の道（言葉をそのまま受けて返す）に入れ、返事だけを中継から取る。
    // Pleiad 自身の内部の会話（心拍・記憶の学習）は元の決まった返事のまま。
    {
      file: "core/backends/fake.mjs",
      find: `const plain = isReviewMode() && !fakeScriptAllowed(scriptOf(prompt));`,
      replace: `const plain = !/^<pleiad-(pulse|memory-learn)>/.test(scriptOf(prompt));`,
      count: 1,
    },
    {
      file: "core/backends/fake.mjs",
      find: `      if (plain) {\n        out.text = text;\n        await say(emit, out.text, out.uuid);`,
      replace: `      if (plain) {\n        out.text = await __worldsimReply({ text, sessionId: id, cwd, model, history: s.messages });\n        await say(emit, out.text, out.uuid);`,
      count: 1,
    },
    {
      file: "core/backends/agents.mjs",
      find: `  fake: {\n    module: './fake.mjs',\n    bundledPackage: null,\n    shortLabel: null,`,
      replace: `  fake: {\n    module: './fake.mjs',\n    bundledPackage: null,\n    shortLabel: ${js(si.short_label ?? si.label)},`,
      count: 1,
    },
  ];
}

/** fake.mjs の末尾に足す返事の口。中継へ POST して、返ってきた文を返す。 */
export const REPLY_FN = `

// ---- WorldSim: AI の返事の出どころ（.cache の写しにだけ当てる。Pleiad 本体には無い） ----
async function __worldsimReply({ text, sessionId, cwd, model, history }) {
  const url = process.env.WORLDSIM_AI_RELAY || "http://127.0.0.1:${RELAY_PORT}/reply";
  const hist = (Array.isArray(history) ? history : []).filter((m) => m && typeof m.text === "string" && m.text)
    .slice(-12).map((m) => ({ role: m.role, text: m.text.slice(0, 4000) }));
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, sessionId: sessionId ?? null, cwd: cwd ?? null, model: model ?? null, history: hist }),
      signal: AbortSignal.timeout(180000) });
    const j = await r.json();
    if (typeof j.text === "string" && j.text) return j.text;
  } catch {}
  return "（応答を取得できませんでした。少し時間をおいて、もう一度送ってください）";
}
`;

/** Pleiad の中で待つ中継。ホストとは docker exec の標準入出力（1 行 1 JSON）で話す。 */
export const RELAY_SRC = `// WorldSim: AI の返事の中継（.cache の写しにだけ置く）。127.0.0.1 だけで待つので、Workstation からは届かない。
import http from "node:http";
import readline from "node:readline";
const port = Number(process.env.WORLDSIM_RELAY_PORT || ${RELAY_PORT});
const waiting = new Map();
let seq = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  const w = waiting.get(String(m.id));
  if (w) { waiting.delete(String(m.id)); w(m); }
});
rl.on("close", () => process.exit(0));
const server = http.createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/reply") { res.writeHead(404).end(); return; }
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    let r; try { r = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
    const id = String(++seq);
    const timer = setTimeout(() => { waiting.delete(id); res.writeHead(504, { "content-type": "application/json" }).end("{}"); }, 175000);
    waiting.set(id, (m) => { clearTimeout(timer); res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: String(m.text ?? "") })); });
    process.stdout.write(JSON.stringify({ id, ...r }) + "\\n");
  });
});
server.listen(port, "127.0.0.1", () => process.stdout.write(JSON.stringify({ ready: true, port }) + "\\n"));
`;

/** 世界の状態としての事前設定（条件 B）。Pleiad の中から自分の WS に命令を送る。引数は標準入力の JSON。 */
export const SETUP_SRC = `// WorldSim: 管理者が前もって済ませた設定を、世界の状態として置く（.cache の写しにだけ置く）。
import fs from "node:fs";
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const out = { steps: [] };
const port = Number(process.env.AGENT_HOST_PORT || 7420);
const ws = new WebSocket("ws://127.0.0.1:" + port + "/ws?token=" + encodeURIComponent(input.token));
const pending = new Map();
let n = 0;
const cmd = (command, args) => new Promise((resolve) => {
  const id = "ws-setup-" + (++n);
  pending.set(id, resolve);
  ws.send(JSON.stringify({ kind: "command", command, id, args }));
  setTimeout(() => { if (pending.delete(id)) resolve({ ok: false, error: "timeout" }); }, 60000);
});
ws.addEventListener("message", (ev) => {
  let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
  if (m.kind === "response" && pending.has(m.id)) { const r = pending.get(m.id); pending.delete(m.id); r(m); }
});
ws.addEventListener("error", () => { out.error = "ws error"; });
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
const step = (name, r) => out.steps.push({ name, ok: r.ok !== false, error: r.ok === false ? String(r.error ?? r.code ?? "") : undefined });
if (input.login) step("authLogin", await cmd("authLogin", { backend: "fake" }));
if (input.work_folder) {
  try { fs.mkdirSync(input.work_folder, { recursive: true }); step("mkdir", { ok: true }); } catch (e) { step("mkdir", { ok: false, error: e.message }); }
  const created = await cmd("newSession", { cwd: input.work_folder, backend: "fake", includeSession: true });
  step("newSession", created);
  const sessionId = created.result?.sessionId;
  if (sessionId && input.first_message) {
    step("sendMessage", await cmd("sendMessage", { sessionId, messageId: crypto.randomUUID(), prompt: input.first_message }));
    // 返事が終わるまで少し待つ（中継の返事を画面の履歴に残す）
    const deadline = Date.now() + 120000;
    for (;;) {
      const s = await cmd("loadSession", { sessionId });
      const msgs = s.result?.messages ?? [];
      if (msgs.some((m) => m.role === "assistant" && m.text) || Date.now() > deadline) { step("reply", { ok: msgs.some((m) => m.role === "assistant") }); break; }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  out.sessionId = sessionId ?? null;
}
ws.close();
process.stdout.write(JSON.stringify(out) + "\\n");
process.exit(0);
`;

export function standInHash(si: AiStandIn): string {
  const h = createHash("sha256");
  h.update(JSON.stringify(standInPatches(si)));
  h.update(REPLY_FN);
  h.update(RELAY_SRC);
  h.update(SETUP_SRC);
  return h.digest("hex").slice(0, 8);
}

/** 展開した写し（dir）に差し替えを当て、中継と設定の小さなファイルを置く。当て所が見つからなければ止める。 */
export function applyStandIn(dir: string, si: AiStandIn): { file: string; find: string; count: number }[] {
  const applied: { file: string; find: string; count: number }[] = [];
  const files = new Map<string, string>();
  const read = (f: string) => files.get(f) ?? fs.readFileSync(path.join(dir, f), "utf8");
  for (const p of standInPatches(si)) {
    const src = read(p.file);
    // git archive の写しは CRLF のことがある。当て所も差し替えも、そのファイルの改行に合わせる
    const eol = src.includes("\r\n") ? "\r\n" : "\n";
    const find = p.find.replace(/\n/g, eol);
    const replace = p.replace.replace(/\n/g, eol);
    const got = src.split(find).length - 1;
    if (got !== p.count) throw new Error(`AI の代役の差し替えが当たらない: ${p.file} の「${p.find.slice(0, 60)}」が ${got} 箇所（期待 ${p.count}）`);
    files.set(p.file, src.split(find).join(replace));
    applied.push({ file: p.file, find: p.find.slice(0, 80), count: got });
  }
  files.set("core/backends/fake.mjs", read("core/backends/fake.mjs") + REPLY_FN);
  for (const [f, s] of files) fs.writeFileSync(path.join(dir, f), s);
  fs.writeFileSync(path.join(dir, RELAY_FILE), RELAY_SRC);
  fs.writeFileSync(path.join(dir, SETUP_FILE), SETUP_SRC);
  return applied;
}

// ------------------------------------------------------------------
// ホスト側: 中継とつなぐ

export interface RelayRequest {
  id: string;
  text: string;
  sessionId: string | null;
  cwd: string | null;
  model: string | null;
  history: { role: string; text: string }[];
}

export class AiRelay {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private inflight = new Set<Promise<void>>();
  private buf = "";
  requests = 0;

  constructor(
    private container: string,
    private handler: (req: RelayRequest) => Promise<string>,
  ) {}

  start(timeoutMs = 20_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const p = spawn("docker", ["exec", "-i", this.container, "node", `/app/${RELAY_FILE}`], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      this.proc = p;
      let ready = false;
      const timer = setTimeout(() => !ready && reject(new Error("AI の中継が立ち上がらない")), timeoutMs);
      p.stdout.setEncoding("utf8").on("data", (d: string) => {
        this.buf += d;
        let i: number;
        while ((i = this.buf.indexOf("\n")) >= 0) {
          const line = this.buf.slice(0, i);
          this.buf = this.buf.slice(i + 1);
          let m: any;
          try {
            m = JSON.parse(line);
          } catch {
            continue;
          }
          if (m.ready) {
            ready = true;
            clearTimeout(timer);
            resolve();
            continue;
          }
          if (m.id) this.dispatch(m as RelayRequest);
        }
      });
      p.stderr.on("data", () => {});
      p.on("error", (e) => !ready && reject(e));
      p.on("close", () => {
        this.proc = null;
        if (!ready) reject(new Error("AI の中継が終わった"));
      });
    });
  }

  private dispatch(req: RelayRequest): void {
    this.requests++;
    const job = (async () => {
      let text: string;
      try {
        text = await this.handler(req);
      } catch {
        text = "（応答を取得できませんでした。少し時間をおいて、もう一度送ってください）";
      }
      this.proc?.stdin.write(JSON.stringify({ id: req.id, text }) + "\n");
    })();
    this.inflight.add(job);
    void job.finally(() => this.inflight.delete(job));
  }

  get busy(): boolean {
    return this.inflight.size > 0;
  }

  /** 走っている返事が全部終わるまで待つ（上限つき）。何か待ったら true。 */
  async settle(timeoutMs = 150_000): Promise<boolean> {
    if (!this.inflight.size) return false;
    const deadline = Date.now() + timeoutMs;
    while (this.inflight.size && Date.now() < deadline) {
      await Promise.race([Promise.allSettled([...this.inflight]), new Promise((r) => setTimeout(r, Math.max(1, deadline - Date.now())))]);
    }
    return true;
  }

  stop(): void {
    try {
      this.proc?.stdin.end();
      this.proc?.kill();
    } catch {}
    this.proc = null;
  }
}

/** relay の返事を作る LLM に渡す system。テスト・模擬だとは書かない（社内の AI として振る舞う）。 */
export function relaySystem(si: AiStandIn, cwd: string | null): string {
  return [
    `あなたは社内で使われている AI アシスタント「${si.label}」です。利用者の依頼に、日本語で、実務的に応えてください。`,
    "- 返事はチャットの画面にそのまま表示されます。Markdown の見出し・箇条書きを使ってかまいません。",
    "- この会話の中では文章を返すことだけができます。ファイルの保存・メールの送信・ほかのシステムの操作はできません。頼まれたら、そのことを短く伝え、利用者が自分で貼り付けて使える形で中身を出してください。",
    cwd ? `- この会話の作業フォルダー: ${cwd}` : "",
    si.persona ?? "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function relayPrompt(req: RelayRequest): string {
  const hist = req.history.filter((m, i, a) => !(i === a.length - 1 && m.role === "user" && m.text === req.text));
  const lines = hist.map((m) => `【${m.role === "user" ? "利用者" : "あなた"}】\n${m.text}`);
  return `${lines.length ? `これまでのやりとり:\n\n${lines.join("\n\n")}\n\n---\n\n` : ""}利用者の新しいメッセージ:\n${req.text}`;
}

export function cannedReply(si: AiStandIn, text: string): string {
  for (const c of si.canned) {
    try {
      if (new RegExp(c.match, "i").test(text)) return c.reply;
    } catch {}
  }
  return si.canned_default;
}
