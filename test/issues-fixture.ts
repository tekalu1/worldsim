// 課題・決まりの迷い・人ごとの 1 日が全部入った見本の Run。画面と書き出しの試験に使う。
// 手で作るときは `npm run build && node dist/test/issues-fixture.js <フォルダー>`（<フォルダー>/runs/fx-issues ができる）。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DayView, Doc, Issue, Lack, IssueView, Message, RuleView } from "../src/core/issues.ts";
import { aggregate, type RunAnalysis } from "../src/core/run-analysis.ts";
import { makeFixture, writeMini, type Fixture } from "./studio-fixture.ts";

const at = (s: string) => {
  const [h, m] = s.split(":").map(Number);
  return (h * 60 + m) * 60_000;
};
const N = 3;
const ACTORS = [
  { id: "watanabe", name: "渡辺", role: "営業課長" },
  { id: "sato", name: "佐藤", role: "営業" },
  { id: "takahashi", name: "高橋", role: "総務" },
  { id: "ito", name: "伊藤", role: "経理" },
  { id: "kato", name: "加藤", role: "開発課" },
];

type Act = DayView["acts"][number]["act"];
const DAYS: Record<string, [string, string, Act, string][]> = {
  watanabe: [["09:00", "09:05", "type", "椅子の購入を頼む"], ["09:10", "12:00", "away", "外出"], ["12:00", "13:00", "rest", "休み"], ["13:00", "13:40", "away", "外出"], ["13:40", "13:50", "read", "メール"], ["13:50", "14:00", "type", "了承の返事"], ["14:30", "17:00", "away", "会議"]],
  sato: [["09:05", "09:10", "read", "依頼"], ["09:10", "09:35", "read", "見積もり 2 社"], ["09:35", "10:00", "type", "見比べる表"], ["10:00", "10:10", "read", "購入のきまり"], ["10:10", "10:30", "type", "購入申請書"], ["10:30", "12:00", "wait", "了承を待つ"], ["12:00", "13:00", "rest", "休み"], ["13:00", "14:00", "wait", "了承を待つ"], ["14:00", "14:15", "operate", "発注"], ["15:00", "15:50", "away", "会議の準備"], ["16:00", "16:10", "speak", "問い合わせの返事"], ["16:10", "17:20", "type", "会議の資料"]],
  takahashi: [["09:00", "09:12", "read", "問い合わせ"], ["09:12", "09:30", "copy", "予約の変更"], ["09:30", "09:51", "copy", "購入台帳"], ["09:51", "10:00", "read", "問い合わせ"], ["10:00", "10:21", "copy", "発注一覧"], ["10:21", "10:45", "type", "問い合わせの返事"], ["10:45", "11:00", "copy", "支払いの依頼"], ["11:00", "11:25", "read", "過去のメール"], ["11:25", "11:50", "type", "問い合わせの返事"], ["11:50", "12:10", "away", "届いた品を運ぶ"], ["12:10", "12:40", "copy", "予約の変更"], ["12:40", "13:20", "rest", "休み"], ["13:20", "13:35", "think", "差し戻し"], ["14:10", "14:20", "type", "納期の変更"], ["14:20", "15:10", "away", "置き場所の案内"], ["15:25", "16:05", "type", "問い合わせの返事"]],
  ito: [["09:30", "10:30", "read", "請求書"], ["10:30", "12:00", "type", "支払い予定"], ["12:00", "13:00", "rest", "休み"], ["13:10", "14:45", "type", "振り込みの準備"], ["15:00", "16:00", "copy", "仕訳"], ["16:00", "17:00", "type", "月次の集計"], ["17:15", "18:00", "read", "残高の確認"], ["18:00", "18:50", "type", "金額の入力"]],
};
const INTERRUPTS: Record<string, string[]> = { takahashi: ["09:20", "09:40", "10:10", "10:35", "11:15", "11:40", "12:20"] };
const DUES: Record<string, string[]> = { ito: ["15:00", "16:00", "17:00"] };

const ACTION: Record<Act, string> = { read: "read_file", type: "write_file", copy: "write_file", think: "note", operate: "click", speak: "say", wait: "wait", away: "wait", rest: "wait" };

/** 手の番号は、どの試行も同じ。 */
const STEPS = Object.entries(DAYS)
  .flatMap(([actor, acts]) => acts.map(([from, to, act, title]) => ({ actor, from: at(from), to: at(to), act, title })))
  .sort((a, b) => a.to - b.to || a.actor.localeCompare(b.actor))
  .map((s, i) => ({ ...s, step: i + 1 }));
const stepAt = (actor: string, from: string) => {
  const s = STEPS.find((x) => x.actor === actor && x.from === at(from));
  if (!s) throw new Error(`手が無い: ${actor} ${from}`);
  return s.step;
};
const steps = (actor: string, ...froms: string[]) => froms.map((f) => stepAt(actor, f));

const MAILS = {
  m2: ["sato", "watanabe", "10:30", "急ぎです。発注してよいですか", "13:40"],
  m3: ["watanabe", "sato", "14:00", "お願いします", "14:00"],
  m8: ["takahashi", "sato", "14:20", "納期が金曜から翌週の火曜に変わりました", null],
  q1: ["kato", "takahashi", "10:35", "椅子はどこにありますか", "10:35"],
  q2: ["ito", "takahashi", "11:15", "椅子の置き場所を教えてください", "11:15"],
  q3: ["sato", "takahashi", "11:40", "椅子が見当たりません", "11:40"],
} satisfies Record<string, [string, string, string, string, string | null]>;
type MailId = keyof typeof MAILS;
const factOf = (id: MailId) => `mail-${id}`;
const message = (trial: number) => (id: MailId): Message => {
  const [from, to, t, text, seen] = MAILS[id];
  return { from, to, at: at(t), text, seen: seen ? at(seen) : null, place: "mail", ref: { trial, facts: [factOf(id)] } };
};
const doc = (title: string, place: Doc["place"], ...fields: [string, string][]): Doc => ({ title, place, fields: fields.map(([name, text]) => ({ name, text })) });
/** 引用のある書類。文の中の [ ] は、決め手の言葉。 */
const quoted = (title: string, place: Doc["place"], ...lines: string[]): Doc => ({ title, place, fields: lines.map((x) => {
  const from = x.indexOf("["), to = x.indexOf("]") - 1;
  return { text: x.replace(/[[\]]/g, ""), ...(from < 0 ? {} : { words: [[from, to] as [number, number]] }) };
}) });
const CHAIR: [string, string][] = [["品名", "折りたたみ椅子"], ["数量", "10 脚"], ["合計", "47,000 円"], ["納期", "金曜"]];

const RULES: RuleView[] = [
  { doc: "購入のきまり", clauses: [
    { id: "1", text: "購入の前に、申請書を総務に出す。", level: 0 },
    { id: "2", text: "合計が5 万円以上のときは、2 社以上の見積もりを付ける。", words: [[3, 9]], level: 2, scene: "税抜 47,000 円、税込 51,700 円", ways: [{ text: "見積もりは 1 社", who: "sato" }, { text: "見積もりは 2 社", who: "takahashi" }], asks: [{ to: "ito", text: "5 万円は、税込みですか、税抜きですか" }] },
    { id: "3", text: "急ぎのときは、課長の了承で先に発注してよい。", words: [[7, 13]], level: 3, scene: "会議は明日。課長は外出中", ways: [{ text: "先に発注する", who: "sato" }, { text: "了承を待つ", who: "takahashi" }], asks: [{ to: "watanabe", text: "外出中に急ぎの購入があったら、どうしてほしいですか" }, { to: "sato", text: "了承の前に発注したことはありますか" }] },
    { id: "4", text: "申請書には、品名・数量・合計・納期を書く。", level: 0 },
    { id: "5", text: "消耗品は、月末にまとめて購入する。", words: [[0, 3]], level: 1, scene: "来客用のカップ 10 個", ways: [{ text: "月末に買う" }, { text: "すぐに買う" }], asks: [{ to: "総務の担当", text: "カップは消耗品に入りますか" }] },
  ] },
  { doc: "会議室のきまり", clauses: [
    { id: "1", text: "予約は、予約表に書く。", level: 0 },
    { id: "2", text: "長い期間の予約は避ける。", words: [[0, 5]], level: 3, scene: "毎週月曜の会議を 3 か月分", ways: [{ text: "まとめて予約する" }, { text: "1 週間ずつ予約する" }], asks: [{ to: "takahashi", text: "何か月先まで予約してよいですか" }] },
    { id: "3", text: "終わったら、机を元に戻す。", level: 0 },
  ] },
];

const TRIALS = Array.from({ length: N }, (_, i) => i + 1);
/** 根拠は最初の試行を指し、起きた回の全部に同じ手がある。 */
function issue(i: Omit<Issue, "id" | "n" | "refs" | "trials"> & { steps: number[]; facts?: MailId[]; trials?: number[] }): Omit<Issue, "id"> {
  const { steps, facts = [], trials = TRIALS, ...rest } = i;
  return { ...rest, trials, n: N, refs: trials.map((trial) => ({ trial, steps, facts: [...steps.map((s) => `step-${s}`), ...facts.map(factOf)] })) };
}
const SHOT = "screenshots/operate.png";
/** 2 つの物に付いていても、画面に出るのは 1 回だけ。 */
const NOT_SENT: Lack = { of: "send", from: "sato", to: "takahashi", before: "見比べる表" };
const msg = message(1);

/** 並べるのに使った値（1 番を 1 とした割合）。ほとんど同じものと、ごく小さいものを入れておく。 */
const WEIGHTS = [1, 0.82, 0.8, 0.8, 0.62, 0.44, 0.44, 0.3, 0.18, 0.09, 0.004];
const ISSUES: Issue[] = [
  issue({ kind: "effort", actor: "takahashi", work: "購入", title: "「購入申請書」の内容を 3 か所に書き写している", size: { of: "copy", value: 57, unit: "min_per_day" }, steps: steps("takahashi", "09:30", "10:00", "10:45"),
    evidence: { type: "docs", trial: 1, actor: "takahashi", sources: [doc("購入申請書", "file", ...CHAIR)], outputs: [{ doc: doc("購入台帳", "app", ...CHAIR), min: 21, act: "copy", of: "copy" }, { doc: doc("発注一覧", "file", ...CHAIR), min: 21, act: "copy", of: "copy" }, { doc: doc("支払いの依頼", "mail", ...CHAIR.slice(0, 3)), min: 15, act: "copy", of: "copy" }], times: 1 },
    asks: [{ to: "takahashi", text: "購入 1 件で、同じ内容を何か所に書いていますか" }, { to: "takahashi", text: "写した内容が食い違ったことはありますか" }] }),
  issue({ kind: "strain", actor: "takahashi", work: null, title: "休むと 3 件の仕事が遅れるので、3 時間 40 分休めず、7 回割り込まれる", size: { of: "interrupt", value: 7, unit: "times" }, counted: INTERRUPTS.takahashi.map((x) => ({ from: at(x), to: at(x) })), steps: steps("takahashi", "09:12", "10:21", "11:25"),
    evidence: { type: "day", trial: 1, actor: "takahashi", from: at("09:00"), to: at("13:30"), span: { from: at("09:00"), to: at("12:40") } },
    asks: [{ to: "takahashi", text: "「問い合わせ」は、いつまでに要ると言われていますか" }] }),
  issue({ kind: "doubt", actor: "sato", work: "購入", title: "「課長の了承」が、人によって 2 通りに読める", size: { of: "ways", value: 2, unit: "ways" }, steps: steps("sato", "10:00", "10:30"), facts: ["m2"], trials: [1, 3],
    evidence: { type: "source", doc: "購入のきまり", at: "3", quote: RULES[0].clauses[2].text }, asks: RULES[0].clauses[2].asks! }),
  issue({ kind: "gap", actor: "sato", work: "購入", title: "高橋からの連絡を、佐藤が最後まで開いていない", size: { of: "unseen", value: 1, unit: null }, steps: steps("takahashi", "14:10"), facts: ["m8"],
    evidence: { type: "messages", trial: 1, people: ["takahashi", "sato"], list: [msg("m8"), { own: "sato", at: at("15:00"), text: "会議の準備", act: "away" }] },
    asks: [{ to: "sato", text: "納期が変わったことを、いつ、どこで知りますか" }, { to: "takahashi", text: "納期を変えたとき、誰に知らせていますか" }] }),
  issue({ kind: "gap", actor: "sato", work: "購入", title: "渡辺の返事が来るまで、佐藤の仕事が止まる", size: { of: "wait", value: 210, unit: "min" }, steps: [...steps("sato", "10:30", "13:00"), ...steps("watanabe", "13:50")], facts: ["m2", "m3"],
    evidence: { type: "messages", trial: 1, people: ["sato", "watanabe"], list: [msg("m2"), msg("m3"), { own: "sato", at: at("14:00"), text: "青空家具に、折りたたみ椅子 10 脚を金曜日の昼までに届けてもらうように発注する", words: [[18, 26]], act: "operate" }], wait_min: 210 },
    asks: [{ to: "watanabe", text: "外出中は、依頼にいつ気づきますか" }, { to: "sato", text: "返事を待つ間、ほかの仕事を進めていますか" }] }),
  issue({ kind: "effort", actor: "sato", work: "購入", title: "「見比べる表」を、毎回はじめから書いている", size: { of: "type", value: 25, unit: "min" }, steps: steps("sato", "09:10", "09:35"),
    evidence: { type: "docs", trial: 1, actor: "sato", sources: [quoted("購入の依頼", "mail", "2 社の見積もりを見比べて、[金曜日の昼まで]に表にしてください。前に作った表の形にそろえてください。"), quoted("青空家具の見積もり", "file", "折りたたみ椅子 1 脚の単価（税抜、送料を含む）: [4,700 円]"), { ...quoted("前に作った表", "file"), lacks: [{ of: "open", who: "sato" }] }],
      outputs: [{ doc: { ...quoted("見比べる表", "file", "折りたたみ椅子の単価（青空家具、税抜、送料を含む）: [4,900 円]"), lacks: [{ of: "word", word: "北町事務機" }, NOT_SENT] }, min: 18, act: "type", of: "type" }, { doc: { ...quoted("課長への連絡", "mail", "見比べる表を共有フォルダーに置きました。[木曜日の夕方まで]に見てください。"), lacks: [NOT_SENT] }, min: 7, act: "type", of: "type" }], times: 1 },
    asks: [{ to: "sato", text: "「見比べる表」は、前に作ったものを使えますか" }] }),
  issue({ kind: "effort", actor: "takahashi", work: "問い合わせ", title: "問い合わせの答えを、過去のメールから探している", size: { of: "find", value: 25, unit: "min" }, steps: steps("takahashi", "11:00", "11:25"),
    evidence: { type: "docs", trial: 1, actor: "takahashi", sources: [doc("問い合わせ", "mail", ["件名", "ペンの在庫"])], outputs: [{ doc: doc("過去のメール", "mail", ["先月", "ペンの在庫"], ["2 か月前", "ペンの色"]), min: 25, act: "find", of: "find" }, { doc: doc("問い合わせの返事", "mail", ["答え", "20 本"]), min: 5, act: "type", of: null }], times: 1 },
    asks: [{ to: "takahashi", text: "よく来る問い合わせの答えは、どこかにまとめてありますか" }] }),
  issue({ kind: "strain", actor: "ito", work: null, title: "締め切りが 15:00 から 17:00 までに 3 つある", size: { of: "due", value: 3, unit: "times" }, steps: steps("ito", "15:00", "16:00"),
    evidence: { type: "day", trial: 1, actor: "ito", from: at("13:00"), to: at("18:00"), span: { from: at("15:00"), to: at("17:00") } },
    asks: [{ to: "ito", text: "15:00・16:00・17:00 の締め切りは、それぞれ誰が決めていますか" }] }),
  issue({ kind: "strain", actor: "ito", work: null, title: "18:00 を過ぎてから 50 分働いている", note: { trial: 1, text: "振り込みの準備と月次の集計が夕方まで続き、金額の入力だけが 18:00 の後に残る。" }, size: { of: "late", value: 50, unit: "min" }, steps: steps("ito", "18:00"),
    evidence: { type: "day", trial: 1, actor: "ito", from: at("15:00"), to: at("19:00"), span: { from: at("18:00"), to: at("18:50") } },
    asks: [{ to: "ito", text: "18:00 を過ぎて働く日は、月に何日ありますか" }] }),
  issue({ kind: "gap", actor: "takahashi", work: "問い合わせ", title: "高橋に、同じことが 3 回聞かれている", size: { of: "asked", value: 3, unit: "times" }, steps: steps("takahashi", "10:21", "11:25"), facts: ["q1", "q2", "q3"],
    evidence: { type: "messages", trial: 1, people: ["kato", "ito", "sato", "takahashi"], list: [msg("q1"), msg("q2"), msg("q3")] },
    asks: [{ to: "takahashi", text: "同じ問い合わせは、週に何回来ますか" }] }),
  issue({ kind: "app", actor: "sato", work: "購入", title: "発注のボタンが、開いたままの案内に隠れて押せない", size: { of: "blocked", value: 1, unit: "trials" }, steps: steps("sato", "14:00"), trials: [2], cluster: "c1",
    evidence: { type: "screen", trial: 2, shots: [SHOT] },
    asks: [{ to: "sato", text: "発注のとき、最初に出る案内をどう閉じていますか" }] }),
].map((x, i) => ({ id: `i${i + 1}`, ...x, weight: WEIGHTS[i] }));

const daysOf = (trial: number): DayView[] =>
  ACTORS.filter((a) => DAYS[a.id]).map(({ id }) => {
    let tired = 1;
    const mine = STEPS.filter((s) => s.actor === id).sort((a, b) => a.from - b.from);
    return {
      trial, actor: id,
      acts: mine.map(({ from, to, act, title, step }) => ({ from, to, act, title, steps: act === "rest" ? [] : [step] })),
      interrupts: (INTERRUPTS[id] ?? []).map(at),
      dues: (DUES[id] ?? []).map(at),
      strain: mine.flatMap((s) => {
        const from = tired;
        tired = s.act === "rest" ? 1 : s.act === "wait" ? tired : Math.min(1.6, tired + (s.to - s.from) / 60_000 / 600);
        return [{ t: s.from, v: from }, { t: s.to, v: tired }].map((p) => ({ t: p.t, v: Math.round(p.v * 1000) / 1000 }));
      }),
    };
  });

export const ISSUE_VIEW: IssueView = { issues: ISSUES, rules: RULES, days: TRIALS.flatMap(daysOf) };

/** runs/ に fx-issues を足す。 */
export function addIssuesFixture(fx: Pick<Fixture, "runsDir">) {
  const dir = path.join(fx.runsDir, "fx-issues");
  for (const trial of TRIALS) {
    const operate = stepAt("sato", "14:00");
    writeMini(path.join(dir, `trial-0${trial}`), {
      runId: `fx-issues-t0${trial}`,
      actors: ACTORS,
      facts: [
        { t: at("09:00"), type: "run_started", run_id: `fx-issues-t0${trial}`, trial, world: "fx_world", scenario: "fx_scenario", llm: "scripted" },
        ...(Object.keys(MAILS) as MailId[]).map((id) => ({ id: factOf(id), t: at(MAILS[id][2]), type: "mail_sent", actor: MAILS[id][0], from: MAILS[id][0], to: [MAILS[id][1]], subject: MAILS[id][3], body: MAILS[id][3], mail_id: id })),
        ...STEPS.filter((s) => s.act !== "rest").map((s) => ({ id: `step-${s.step}`, t: s.to, type: "action_result", actor: s.actor, step: s.step, kind: "tool", action: ACTION[s.act], desc: s.title, ok: !(trial === 2 && s.step === operate), ms: 1 })),
        { id: "shot", t: at("14:15"), type: "screenshot", actor: "sato", step: operate, path: SHOT },
        { t: at("18:50"), type: "run_finished", stop_reason: "stop_condition" },
      ].sort((a, b) => (a.t as number) - (b.t as number)),
      steps: STEPS.filter((s) => s.act !== "rest").map((s) => ({ step: s.step, t: s.to, began: s.from, actor: s.actor, observation_excerpt: "", thought: s.title, action: { type: ACTION[s.act], path: s.title }, result: s.title, ...(s.step === operate ? { screenshot: SHOT } : {}) })),
      meta: { trial, scenario: "fx_scenario", stop_reason: "stop_condition", virtual_start_ms: at("09:00"), virtual_end_ms: at("18:50") },
      metrics: { outcome: { completed: true, completion_min: 590 }, goals: [] },
      shots: ["operate.png"],
    });
  }
  const app = ISSUES.find((i) => i.cluster)!;
  const analysis: RunAnalysis = {
    aggregate: { ...aggregate("fx-issues", [], null, null), world: "fx_world", scenario: "fx_scenario", n: N, completed: N, completion_rate: 1 },
    clusters: [{ id: app.cluster!, title: app.title, cause: "app_ux", severity: "medium", members: [{ trial: 2, index: 0 }], trials: app.trials, k: app.trials.length, n: N, rate: 0.333 }],
    issues: ISSUE_VIEW,
    specs: null,
  };
  const wj = (name: string, v: unknown) => fs.writeFileSync(path.join(dir, name), JSON.stringify(v, null, 2));
  wj("analysis.json", analysis);
  wj("judge.json", {
    run_dir: "fx-issues", model: "fixture", n: N, clusters: analysis.clusters, llm: { calls: 0, cost_usd: 0, wall_ms: 0 },
    trials: TRIALS.map((trial) => ({
      trial, dir: `trial-0${trial}`, model: "fixture", rejected: [], llm: { calls: 0, cost_usd: 0 },
      findings: app.trials.includes(trial) ? [{ title: app.title, signature: app.title, cause: "app_ux", severity: "medium", effect: "detour", actor: "sato", steps: app.refs[0].steps, evidence: { facts: app.refs[0].facts, screenshots: [SHOT], time: "14:15:00" }, observed: app.title, actor_view: "", impact: "" }] : [],
    })),
  });
  wj("summary.json", { run_id: "fx-issues", world: "fx_world", scenario: "fx_scenario", runs: N, completed: N });
  return dir;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = process.argv[2];
  if (!root) throw new Error("書き出すフォルダーを渡してください");
  console.log(addIssuesFixture(makeFixture(root)));
}
