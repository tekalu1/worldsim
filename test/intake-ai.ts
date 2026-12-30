// 資料の読み取りと分析に、決まった返事をする偽の Claude API（examples/meeting-room の 4 件）。Studio の試験と Playwright の smoke が、本物の CLI を子の処理で流すときに使う。
import http from "node:http";
import type { AddressInfo } from "node:net";
import { candidateDate } from "./days-ai.ts";

const person = (text: string) => ({ text, kind: "person" });
const say = (kind: string, text: string, ...quotes: string[]) => ({ kind, text, quotes });
const READ: Record<string, object> = {
  "会議室の使い方.md": { type: "file", use: "inside", about: "own", date: "2026-04-01", names: [person("三浦"), person("岡")], claims: [
    say("role", "三浦は管理係で、会議室の申し込みを受ける", "会議室を使う人は、使う日の前日 17:00 までに、管理係の三浦へメールで申し込みます。"),
    say("rule", "申し込みは、使う日の前日 17:00 まで", "会議室を使う人は、使う日の前日 17:00 までに、管理係の三浦へメールで申し込みます。"),
    say("task", "三浦は予約表に書き込んでから返事をする", "三浦は、予約表に書き込んでから、申し込んだ人へ「予約できました」と返事をします。"),
    say("rule", "申し込みが重なったら、先に届いた方を優先する", "同じ部屋・同じ時刻に申し込みが重なったときは、先に届いた方を優先します。"),
    say("role", "岡は受付にいる", "社外のお客さまが来る会議は、受付の岡へも前もって知らせます。"),
    say("time", "管理係の受付は 9:00 から 17:30 まで", "管理係の受付時間は 9:00 から 17:30 までです。"),
    say("rule", "申し込みは 3 日前まで", "使う日の 3 日前までに申し込みます。"),
  ] },
  "予約表.csv": { type: "file", use: "inside", about: "own", date: null, names: [person("早川"), person("沢田")], claims: [
    say("document", "予約表に、日付・部屋・定員・時刻・使う人・人数・目的がある", "日付,部屋,定員,始まり,終わり,使う人,人数,目的"),
    say("rule", "小会議室の定員は 6 人", "2026-10-19,小会議室,6,13:00,14:00,企画の沢田,4,資料の確認"),
  ] },
  "メールの控え.txt": { type: "mail", use: "inside", about: "own", date: "2026-10-14", names: [person("早川"), person("三浦"), person("沢田"), person("岡")], claims: [
    say("message", "早川から三浦へ、大会議室の予約の依頼が届く", "差出人: 早川\n宛先: 三浦", "大会議室をお願いします。"),
    say("time", "早川の依頼は 9:20 に届く", "差出人: 早川", "日時: 2026-10-14 9:20"),
    say("message", "沢田から三浦へ、大会議室の空きの問い合わせが届く", "差出人: 沢田\n宛先: 三浦", "大会議室は空いていますか。"),
  ] },
  "使う人への聞き取り.md": { type: "file", use: "outside", about: "own", date: "2026-09-25", names: [person("早川"), person("沢田"), person("三浦")], claims: [
    say("trouble", "予約の返事を待つのに毎回 1 時間 30 分かかる", "返事を待つのに毎回 1 時間 30 分くらいかかっている。"),
    say("trouble", "三浦は部屋が空いたかを 1 日に 4 回見に行く", "部屋が空いたかを 1 日に 4 回は見に行っている。"),
  ] },
};
const PLANS = "今週の予定.md";
/** 見本に足して使う 1 件。留守と、決まりの食い違いが入っている。 */
export const EXTRA = { name: PLANS, text: ["# 今週の予定", "", "- 受付の岡は、10:00 から 11:00 まで席を外します。", "- 会議室の申し込みは、使う日の 2 日前までにお願いします。", ""].join("\n") };
READ[PLANS] = { type: "file", use: "inside", about: "own", date: "2026-10-12", names: [person("岡")], claims: [
  say("time", "岡は 10:00 から 11:00 まで席を外す", "受付の岡は、10:00 から 11:00 まで席を外します。"),
  say("rule", "申し込みは、使う日の 2 日前まで", "会議室の申し込みは、使う日の 2 日前までにお願いします。"),
] };
/** 上に無い資料。仕事は 1 つも書いていない。 */
const OTHER = { type: "file", use: "inside", about: "own", date: null, names: [], claims: [] };

const GUESS = "資料に無いので、例として置いた";
/** 「言えることの一覧」にある物だけを根拠にする。 */
function draft(prompt: string) {
  const known = [...prompt.matchAll(/^([sp]\d+(?:\.\d+)?) \[\w+\] (.*)$/gm)].map((m) => ({ id: m[1], text: m[2] }));
  const by = (word: string) => {
    const c = known.find((k) => k.text.includes(word));
    return c ? { from: [c.id], guess: "" } : { from: [], guess: GUESS };
  };
  const job = /^(j\d+) /m.exec(prompt.split("今日の仕事\n")[1])![1];
  const g = { from: [], guess: GUESS }, away = by("席を外す"), rules = [by("前日 17:00"), by("2 日前")].flatMap((r) => r.from);
  return {
    name: "会議室の予約", people: [
      { id: "ishida", name: "石田", role: "管理係", org: "", ...by("会議室の申し込みを受ける"), goal: { text: "会議室の申し込みを受け、予約表に書き込んで返事をする", ...by("予約表に書き込んで") }, waits: true, knows: [] },
      { id: "aoki", name: "青木", role: "営業", org: "", ...by("予約の依頼"), goal: { text: "会議室の返事を受け取り、お客さまに場所を伝える", ...g }, waits: true, knows: [] },
      { id: "ueno", name: "上野", role: "企画", org: "", ...by("空きの問い合わせ"), goal: { text: "説明会の部屋を決める", ...g }, waits: true, knows: [] },
      { id: "eguchi", name: "江口", role: "受付", org: "", ...by("受付にいる"), goal: { text: "来客のある会議を確かめる", ...g }, waits: true, knows: [] },
    ],
    place: { name: "事務室", ...g }, date: { ...candidateDate(prompt), ...g }, start: { at: "09:00", ...by("受付は 9:00") }, stop: { at: "12:00", ...g }, files: [],
    events: [
      { kind: "mail", time: { at: "09:20", ...by("9:20 に届く") }, sender: "aoki", sender_name: "青木", sender_org: "", to: ["ishida"], subject: "会議室の予約", body: "明日の 14:00 から 15:30 まで、大会議室をお願いします。", ...by("予約の依頼") },
      ...[["absence", "10:00"], ["return", "11:00"]].map(([kind, at]) => ({ kind, time: { at, ...away }, sender: "", sender_name: "", sender_org: "", to: ["eguchi"], subject: "", body: "", ...away })),
      { kind: "mail", time: { at: "10:40", ...g }, sender: "ueno", sender_name: "上野", sender_org: "", to: ["ishida"], subject: "明日の部屋", body: "明日の 14:00 から 1 時間、大会議室は空いていますか。", ...by("空きの問い合わせ") },
    ],
    jobs: [], tasks: [
      { job, name: "予約の返事をする", done: { sender: "ishida", to: "aoki", words: [] }, ...by("予約表に書き込んで") },
      { job, name: "空きの問い合わせに答える", done: { sender: "ishida", to: "ueno", words: [] }, ...by("空きの問い合わせ") },
    ],
    cannot: [{ what: "使い終わった机を元に戻す", why: "体を使う作業" }], conflicts: rules.length === 2 ? [{ text: "会議室の申し込みの締め切りが、資料によって違う", from: rules }] : [],
  };
}

/** 返事を待つ困りごとは、動かして見つけた「連絡を開いていない」と同じとする。 */
function match(prompt: string) {
  const [troubles, issues] = prompt.split("見つけた課題").map((t) => [...t.matchAll(/^([\w.-]+): (.*)$/gm)]);
  return { matches: troubles.map(([, trouble, text]) => ({ trouble, issue: (text.includes("返事を待つ") && issues.find((i) => i[2].includes("開いていない"))?.[1]) || null })) };
}

/** 全部の文が、1 つの仕事のこと。 */
const jobs = (prompt: string) => ({ jobs: [{ id: "n1", name: "申し込みを受けて返事をする", who: ["管理係"] }], of: [...prompt.matchAll(/^([sp]\d+(?:\.\d+)?) /gm)].map((m) => ({ claim: m[1], job: "n1" })) });

/** 挙がった課題は、どれもその 1 日で起きたとする。 */
const again = (prompt: string) => ({ results: [...prompt.slice(prompt.indexOf("## 確かめる課題")).matchAll(/^### (p\d+): /gm)].map((m) => ({ id: m[1], reached: true, occurred: true, facts: [/f\d{4}/.exec(prompt)?.[0]], reason: "見た", parts: [{ say: "題", facts: [/f\d{4}/.exec(prompt)?.[0]], ok: true }] })) });

type Step = "read" | "said" | "jobs" | "build" | "judge" | "other";
function answer(prompt: string, system: string): [Step, object] {
  if (system.includes("ある職場の資料を 1 つ読み")) return ["read", READ[/^資料 [0-9a-f]+: (?:.*\/)?(.*)$/m.exec(prompt)![1]] ?? OTHER];
  if (system.includes("引用と、それをもとに書いた文")) return ["said", { answers: [...prompt.matchAll(/^資料 [0-9a-f]+: 組 (\d+)$/gm)].map((m) => ({ i: Number(m[1]), ok: true })) }];
  if (system.includes("仕事ごとに分けます")) return ["jobs", jobs(prompt)];
  if (system.includes("職場のある日を模擬する")) return ["build", draft(prompt)];
  if (system.includes("置いた日付・時刻")) return ["other", { violations: [] }];
  if (system.includes("困りごとと、その職場を模擬して見つけた課題")) return ["judge", match(prompt)];
  if (/評価者です|点検する|負担を見つけます/.test(system)) return ["judge", { findings: [], burdens: [] }];
  if (prompt.includes("## 確かめる課題")) return ["judge", again(prompt)];
  return ["other", { thought: "", action: { type: "wait", minutes: 20 } }];
}

export interface IntakeAi {
  env: Record<string, string>;
  /** 来た呼び出しの順。 */
  steps: Step[];
  /** 来た呼び出しの文。steps と同じ並び。 */
  sent: string[];
  /** 返事を待たせている数。 */
  waiting(): number;
  /** この種類の呼び出しは、残りの数だけ答えたら黙る。 */
  allow: Partial<Record<Step, number>>;
  /** 黙らせていた分にも答える。 */
  release(): void;
  close(): Promise<void>;
}

export async function serveIntakeAi(): Promise<IntakeAi> {
  const held = new Set<() => void>(), steps: Step[] = [], sent: string[] = [], allow: IntakeAi["allow"] = {};
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d) => chunks.push(d)).on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { system?: unknown; messages: { content: unknown }[] };
      const textOf = (v: unknown): string => (typeof v === "string" ? v : Array.isArray(v) ? v.map((x) => (x as { text?: string }).text ?? "").join("\n") : "");
      const prompt = body.messages.map((m) => textOf(m.content)).join("\n"), [step, reply] = answer(prompt, textOf(body.system));
      steps.push(step);
      sent.push(`${textOf(body.system)}\n${prompt}`);
      const send = () => void (held.delete(send), res.destroyed || res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(reply) }], stop_reason: "end_turn", usage: {} })));
      const left = allow[step];
      if (left === undefined || left > 0) {
        if (left !== undefined) allow[step] = left - 1;
        return send();
      }
      held.add(send);
      res.on("close", () => held.delete(send));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    env: { WORLDSIM_LLM: "api", WORLDSIM_ANTHROPIC_API_KEY: "test-key", WORLDSIM_ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    steps, sent, allow,
    waiting: () => held.size,
    release() {
      for (const k of Object.keys(allow) as Step[]) delete allow[k];
      for (const f of [...held]) f();
    },
    close: () => new Promise((r) => {
      server.closeAllConnections();
      server.close(() => r());
    }),
  };
}
