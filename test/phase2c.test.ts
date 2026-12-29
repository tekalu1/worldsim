// Phase 2c: 作業記憶・中身と順番の終わりの条件・返事をするだけの Actor・交互ループの計測。
import { fsStore } from "../src/store-fs.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ActorRuntime, type RunContext } from "../src/core/actor.ts";
import { countAlternations, countRereads } from "../src/analyze.ts";
import { actorDigest, compareActorStates } from "../src/checkpoint.ts";
import { conditionDirs, evalCondition, fileNameKeys, mailMatches, needsMailBodies, type CondEnv, type MailRec } from "../src/core/conditions.ts";
import type { RpcClient, RpcResponse } from "../src/infra/rpc.ts";
import { loadScenario, loadWorld, parseScenario } from "../src/load.ts";
import { ScriptedProvider } from "../src/llm/scripted.ts";
import { readBlob, RunLog, type ActorStepRecord } from "../src/core/records.ts";
import { actionMemo, READ_MEMORY_LIMITS, readMemoryChars, upsertReadMemory, type ReadMemoryEntry } from "../src/core/memory.ts";
import { calendar } from "../src/core/schema.ts";
import { buildPrompt, renderReadMemory } from "../src/core/prompt.ts";
import type { Condition } from "../src/core/schema.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-p2c-"));
const world = loadWorld(path.resolve("worlds/pleiad_team.yaml")).world;

// ---------------------------------------------------------------- 作業記憶
const ent = (kind: "mail" | "file", key: string, content: string, step = 1): Parameters<typeof upsertReadMemory>[1] => ({ kind, key, label: key, content, step, t: step * 1000 });

test("作業記憶: 同じものを読み直したら 1 件のまま新しい内容に替わり、いちばん後ろへ動く", () => {
  let m: ReadMemoryEntry[] = [];
  m = upsertReadMemory(m, ent("mail", "m1", "古い"));
  m = upsertReadMemory(m, ent("file", "/a.md", "A"));
  m = upsertReadMemory(m, ent("mail", "m1", "新しい", 3));
  assert.deepEqual(m.map((e) => `${e.kind}:${e.key}`), ["file:/a.md", "mail:m1"]);
  assert.equal(m[1].content, "新しい");
  assert.equal(m[1].step, 3);
  // メールの id とファイルのパスは別のもの（同じ文字列でも混ざらない）
  m = upsertReadMemory(m, ent("file", "m1", "ファイルの m1"));
  assert.equal(m.length, 3);
});

test("作業記憶: 1 件の長さ・件数・合計の上限。超えたら古いものから落とし、切ったものには印が付く", () => {
  const long = upsertReadMemory([], ent("file", "/big", "あ".repeat(READ_MEMORY_LIMITS.maxItemChars + 500)));
  assert.equal(long[0].content.length, READ_MEMORY_LIMITS.maxItemChars);
  assert.equal(long[0].truncated, true);
  assert.equal(upsertReadMemory([], ent("file", "/s", "短い"))[0].truncated, false);

  let m: ReadMemoryEntry[] = [];
  for (let i = 0; i < 20; i++) m = upsertReadMemory(m, ent("mail", `m${i}`, "x".repeat(2000), i));
  assert.ok(m.length <= READ_MEMORY_LIMITS.maxItems);
  assert.ok(readMemoryChars(m) <= READ_MEMORY_LIMITS.maxTotalChars);
  assert.equal(m[m.length - 1].key, "m19", "いちばん新しいものは残る");
  assert.ok(!m.some((e) => e.key === "m0"), "古いものから落ちる");
});

test("作業記憶の表示: 読んだ中身だけを載せる。途中までのものには印、無ければ節ごと出さない", () => {
  const m = upsertReadMemory(upsertReadMemory([], { kind: "mail", key: "abc", label: "差出人: suzuki@example.test / 件名: 依頼", content: "案内文をお願いします", step: 2, t: 9 * 3600_000 + 12 * 60_000 }), {
    ...ent("file", "/mnt/shared/guide.md", "ガイド本文", 4),
    truncated: true,
  });
  const text = renderReadMemory(m, "2026-10-19");
  assert.match(text, /^## 読んだもの/);
  assert.match(text, /### メール id "abc" 差出人: suzuki@example.test \/ 件名: 依頼（10 月 19 日（月）09:12 に読んだ）\n案内文をお願いします/);
  assert.match(text, /### ファイル \/mnt\/shared\/guide\.md（.* に読んだ・途中まで）\nガイド本文/);

  const base = { date: "2026-10-19", now: 0, history: [], newMailCount: 0, heard: [], lastResult: null, browser: null, screenChanged: false };
  assert.ok(!buildPrompt({ ...base, readMemory: [] }).prompt.includes("読んだもの（"));
  assert.ok(buildPrompt({ ...base, readMemory: m }).prompt.includes("案内文をお願いします"));
});

// ---------------------------------------------------------------- 交互ループ
const rd = (n: number, actor: string, target: string): ActorStepRecord =>
  ({ step: n, t: n, w: "", actor, observation_excerpt: "", thought: "", action: target.startsWith("/") ? { type: "read_file", path: target } : { type: "read_mail", id: target }, result: "", llm: null }) as ActorStepRecord;

test("countAlternations: A,B,A,B のように行き来する読み直しの連続を 1 ループと数える", () => {
  const seq = (actor: string, ...t: string[]) => t.map((x, i) => rd(i + 1, actor, x));
  assert.deepEqual(countAlternations(seq("a", "m1", "/f", "m1", "/f")), { loops: 1, reads: 2 });
  assert.deepEqual(countAlternations(seq("a", "m1", "/f", "m1", "/f", "m1", "/f")), { loops: 1, reads: 4 });
  // 1 回戻っただけ（A,B,A）はループではない。読み直しは rereads の側で数える
  assert.deepEqual(countAlternations(seq("a", "m1", "/f", "m1", "m2")), { loops: 0, reads: 0 });
  // 同じものを続けて読むのは往復ではない
  assert.deepEqual(countAlternations(seq("a", "m1", "m1", "m1", "m1")), { loops: 0, reads: 0 });
  // 間に別の手があっても、読む手だけを並べる / Actor ごとに別に数える
  const mixed = [rd(1, "a", "m1"), rd(2, "b", "m1"), rd(3, "a", "/f"), rd(4, "b", "/f"), rd(5, "a", "m1"), rd(6, "b", "m1"), rd(7, "a", "/f"), rd(8, "b", "/f")];
  assert.deepEqual(countAlternations(mixed), { loops: 2, reads: 4 });
});

// id が "latest" の読み（毎回違うメールを指す）と、失敗した読みの扱い
const rdr = (n: number, actor: string, action: Record<string, unknown>, result: string): ActorStepRecord =>
  ({ step: n, t: n, w: "", actor, observation_excerpt: "", thought: "", action, result, llm: null }) as ActorStepRecord;
const head = (subject: string) => `差出人: suzuki@example.test\n件名: ${subject}\n日時: 09:00\n\n本文`;

test("countRereads: id が latest でも、結果の頭が違えば別のメール（読み直しに数えない）、同じなら読み直し", () => {
  const latest = (n: number, subject: string) => rdr(n, "a", { type: "read_mail", id: "latest" }, head(subject));
  // 別のメールを latest で 2 回読んだだけ → 読み直しは 0
  assert.equal(countRereads([latest(1, "依頼"), latest(2, "返事")]).read_mail, 0);
  // 同じメールを latest で読み直した → 1
  assert.equal(countRereads([latest(1, "依頼"), latest(2, "返事"), latest(3, "依頼")]).read_mail, 1);
  // id で読んだあと latest で同じメールを読んだ → 1
  assert.equal(countRereads([rdr(1, "a", { type: "read_mail", id: "m1" }, head("依頼")), latest(2, "依頼")]).read_mail, 1);
  // Actor が違えば同じメールでも別（人ごとに数える）
  assert.equal(countRereads([latest(1, "依頼"), rdr(2, "b", { type: "read_mail", id: "latest" }, head("依頼"))]).read_mail, 0);
});

test("countRereads: 失敗した読み（「失敗: …」）は読み直しに数えない。結果の頭が無い記録は id で見る", () => {
  const fail = (n: number) => rdr(n, "a", { type: "read_file", path: "/mnt/shared/x.md" }, "失敗: ファイルがありません");
  const ok = (n: number) => rdr(n, "a", { type: "read_file", path: "/mnt/shared/x.md" }, "# 本文");
  assert.equal(countRereads([fail(1), fail(2), ok(3)]).total, 0, "失敗は読んだことにならない");
  assert.equal(countRereads([fail(1), ok(2), ok(3)]).read_file, 1);
  assert.equal(countRereads([rd(1, "a", "m1"), rd(2, "a", "m1")]).read_mail, 1, "結果の頭が無ければ id で見分ける");
  // 自分が書いたあとの読み直し（確認）は数えない
  const w = rdr(2, "a", { type: "write_file", path: "/mnt/shared/x.md" }, "書きました");
  assert.equal(countRereads([ok(1), w, ok(3)]).read_file, 0);
});

test("countAlternations: latest でも結果の頭で見分け、失敗した読みは並べない", () => {
  const latest = (n: number, subject: string) => rdr(n, "a", { type: "read_mail", id: "latest" }, head(subject));
  const file = (n: number, result = "# 本文") => rdr(n, "a", { type: "read_file", path: "/mnt/shared/x.md" }, result);
  // 毎回違うメールを latest で読み、間にファイルを読むだけ → 往復ではない
  assert.deepEqual(countAlternations([latest(1, "m1"), file(2), latest(3, "m2"), file(4), latest(5, "m3"), file(6)]), { loops: 0, reads: 0 });
  // 同じメールとファイルを行き来する → 1 ループ
  assert.deepEqual(countAlternations([latest(1, "m1"), file(2), latest(3, "m1"), file(4)]), { loops: 1, reads: 2 });
  // 失敗した読みは往復に入らない
  assert.deepEqual(countAlternations([latest(1, "m1"), file(2, "失敗: なし"), latest(3, "m1"), file(4, "失敗: なし")]), { loops: 0, reads: 0 });
});

// ---------------------------------------------------------------- 終わりの条件
const mail = (id: string, from: string, to: string, t: number, body = "", subject = "件名"): MailRec => ({ id, via: "mail", from, to: [to], subject, body, t });
const T = "tanaka@example.test";
const S = "sato@example.test";
const B = "suzuki@example.test";
const draft = { path: "/mnt/shared/定例会議案内文.md", fresh: true };
const guide = { path: "/mnt/shared/Pleiad利用ガイド.md", fresh: false };

const cond = (c: unknown): Condition => parseScenario(
  { name: "t", start: "09:00", events: [], stop: { at: "11:00", when: c }, limits: {} },
  world,
).stop.when!;

test("条件: 返事の「後」に報告が出たときだけ満たす（順番）", () => {
  const c = cond({ mail_exists: { from: T, to: B, after: { from: S, to: T } } });
  const files = [draft, guide];
  const before: CondEnv = { files, messages: [mail("1", T, B, 10), mail("2", S, T, 20)] };
  const after: CondEnv = { files, messages: [mail("2", S, T, 20), mail("3", T, B, 30)] };
  assert.equal(evalCondition(c, before), false, "確認の前の報告では終わらない");
  assert.equal(evalCondition(c, after), true);
  assert.equal(evalCondition(c, { files, messages: [mail("3", T, B, 30)] }), false, "確認の返事が無ければ終わらない");
  // 報告が 2 通あり、前のは確認の前・後のは確認の後 → 後のものが当たる
  assert.equal(evalCondition(c, { files, messages: [mail("1", T, B, 10), mail("2", S, T, 20), mail("3", T, B, 30)] }), true);
  // after が無ければ従来どおり、あるかないかだけ
  assert.equal(evalCondition(cond({ mail_exists: { from: T, to: B } }), before), true);
});

test("条件: メールの本文が、この Run で増えた共有フォルダーのファイルに触れているか", () => {
  const c = cond({ mail_exists: { from: T, to: B, body_mentions_file: { dir: "/mnt/shared", new_only: true } } });
  const env = (body: string, files = [draft, guide]): CondEnv => ({ files, messages: [mail("1", T, B, 1, body)] });
  assert.equal(evalCondition(c, env("案内文の下書きができました")), false, "ファイル名に触れていない");
  assert.equal(evalCondition(c, env("定例会議案内文.md を共有フォルダーに置きました")), true);
  assert.equal(evalCondition(c, env("定例会議案内文を共有フォルダーに置きました")), true, "拡張子なしの名前でも");
  assert.equal(evalCondition(c, env("Pleiad利用ガイド.md を読みました")), false, "最初からあったファイルは数えない");
  assert.equal(evalCondition(c, env("定例会議案内文.md を置きました", [guide])), false, "新しいファイルが無ければ満たさない");
  assert.equal(evalCondition(cond({ mail_exists: { from: T, to: B, body_mentions_file: { dir: "/mnt/shared" } } }), env("Pleiad利用ガイド.md を読みました")), true, "new_only でなければ最初からあるものでもよい");
  assert.equal(evalCondition(c, env("/mnt/shared/定例会議案内文.md")), true);
});

test("条件: 差出人・宛先は大文字小文字を区別せず、cc も宛先に数える。本文の語は全部要る", () => {
  const m: MailRec = { id: "1", via: "mail", from: "Tanaka@Example.test", to: [S], cc: [B], subject: "【報告】案内文", body: "確認 済みです", t: 1 };
  assert.equal(mailMatches(m, { from: T, to: B }, []), true);
  assert.equal(mailMatches(m, { from: T, to: B, subject: "報告" }, []), true);
  assert.equal(mailMatches(m, { from: T, to: B, body_contains: ["確認", "済み"] }, []), true);
  assert.equal(mailMatches(m, { from: T, to: B, body_contains: ["確認", "未"] }, []), false);
  assert.equal(mailMatches(m, { from: S, to: B }, []), false);
});

test("条件: 短すぎるファイル名では偶然の一致を拾わない。作る控えの場所・本文の要否を返す", () => {
  assert.deepEqual(fileNameKeys("/mnt/shared/a.md"), ["a.md"], "名前が 1 文字の a は使わず、a.md だけ");
  assert.deepEqual(fileNameKeys("/mnt/shared/a"), [], "3 文字に満たない名前は使わない");
  assert.deepEqual(fileNameKeys("/mnt/shared/案内文.md").sort(), ["案内文", "案内文.md"].sort());
  const c = cond({ all: [{ new_files: { dir: "/mnt/shared", min: 1 } }, { mail_exists: { from: T, to: B, body_mentions_file: { dir: "/mnt/out" }, after: { from: S, to: T, body_mentions_file: { dir: "/mnt/in" } } } }] });
  assert.deepEqual([...conditionDirs(c)].sort(), ["/mnt/in", "/mnt/out", "/mnt/shared"]);
  assert.equal(needsMailBodies(c), true);
  assert.equal(needsMailBodies(cond({ mail_exists: { from: T, to: B } })), false);
  assert.equal(needsMailBodies(cond({ new_files: { dir: "/mnt/shared", min: 1 } })), false);
});

test("Scenario: first_task 系の終わりは「確認の依頼 → 返事 → 下書きに触れた部長への報告」。条件の綴りの誤りは読み込みで落とす", () => {
  for (const f of ["first_task", "first_task_preconfigured", "first_task_branch_preconfig"]) {
    const sc = loadScenario(path.resolve(`scenarios/${f}.yaml`), world);
    const when = sc.stop.when!;
    assert.deepEqual([...conditionDirs(when)], ["/mnt/shared"], f);
    assert.ok(needsMailBodies(when), f);
    // 実際の流れを当てる: 報告が確認の前 → 終わらない / 後 → 終わる
    const files = [draft, guide];
    const ask = mail("0", T, S, 0, "定例会議案内文.md を見てください");
    assert.equal(evalCondition(when, { files, messages: [ask, mail("1", T, B, 1, "定例会議案内文.md です"), mail("2", S, T, 2, "確認しました")] }), false, f);
    assert.equal(evalCondition(when, { files, messages: [ask, mail("2", S, T, 2, "確認しました"), mail("3", T, B, 3, "定例会議案内文.md を確認してもらいました")] }), true, f);
    // 確認を頼む前の佐藤さんの返事（朝のやりとりなど）は確認に数えない
    assert.equal(evalCondition(when, { files, messages: [mail("2", S, T, -1, "おはようございます"), ask, mail("3", T, B, 3, "定例会議案内文.md を確認してもらいました")] }), false, f);
  }
  assert.throws(
    () => cond({ mail_exists: { from: "tanaka@example.tset", to: B } }),
    /tanaka@example\.tset は World にも events にも出てこない/,
  );
});

// ---------------------------------------------------------------- 返事をするだけの Actor（reactive）
interface Fake {
  inbox: { id: string; from: string; from_name?: string; to: string[]; subject: string; text: string }[];
  files: Record<string, string>;
  sent: { to: string[]; subject: string; body: string }[];
}

function fakeRpc(f: Fake): RpcClient {
  const ok = (result: unknown): RpcResponse => ({ ok: true, result, events: [], ms: 1, rtt: 1 });
  return {
    async close() {},
    async call(op, args = {}) {
      switch (op) {
        case "mail.list":
          return ok({ messages: f.inbox.filter((m) => m.to.includes(String(args.to))).map((m) => ({ id: m.id, from: m.from, from_name: m.from_name ?? "", subject: m.subject })) });
        case "mail.read": {
          const m = f.inbox.find((x) => x.id === args.id)!;
          return ok({ id: m.id, from: m.from, to: m.to, subject: m.subject, text: m.text });
        }
        case "fs.read":
          return ok({ path: args.path, text: f.files[String(args.path)] ?? "", binary: false, truncated: false });
        case "fs.write":
          f.files[String(args.path)] = String(args.content);
          return ok({ path: args.path, created: true, bytes: String(args.content).length });
        case "mail.send":
          f.sent.push({ to: args.to as string[], subject: String(args.subject), body: String(args.body) });
          return ok({ id: `sent${f.sent.length}` });
        default:
          return { ok: false, error: { code: "UNKNOWN", message: op }, events: [], ms: 0, rtt: 0 };
      }
    },
  };
}

function rig(actorId: string, scripts: ConstructorParameters<typeof ScriptedProvider>[0], fake: Fake) {
  const store = fsStore(tmp());
  const log = new RunLog(store);
  const llm = new ScriptedProvider(scripts);
  const woken: string[] = [];
  const ctx: RunContext = {
    log,
    llm,
    date: "2026-10-19",
    limits: { max_llm_calls: 150, max_wall_minutes: 45, max_steps_per_actor: 80, max_cost_usd: 3 },
    counters: { llmCalls: 0, costUsd: 0, step: 0, llmWallMs: 0 },
    limitHit: null,
    heard: new Map(),
    wake: (id) => void woken.push(id),
    listenersOf: () => [],
    actorByAddress: (a) => world.actors.find((x) => world.infrastructure.workstations[x.workstation].mail === a)?.id,
    markDirty: () => {},
  };
  const actor = world.actors.find((a) => a.id === actorId)!;
  return { rt: new ActorRuntime(actor, world, fakeRpc(fake), ctx), llm, log, store, woken, ctx };
}

/** 1 手を終えるまで進める。 */
async function hand(rt: ActorRuntime, now: number) {
  const r = await rt.takeTurn(now);
  return rt.exportState().doing ? await rt.takeTurn(now + r.durationMs) : r;
}

const request = { id: "m1", from: T, from_name: "田中 美咲", to: [B], subject: "【報告】案内文", text: "案内文を /mnt/shared/定例会議案内文.md に置きました。佐藤さんの確認も済みです。" };

test("暦は月曜始まり。週替わり・年越し・うるう日も仮想時計に従う", () => {
  assert.match(calendar(), /^今週 10\/19月 .*10\/25日\n来週 10\/26月 .*11\/1日$/);
  assert.match(calendar("2026-12-27"), /^今週 12\/21月 .*12\/27日\n来週 12\/28月 .*1\/1金/);
  assert.match(calendar("2026-12-27", 86_400_000), /^今週 12\/28月 .*1\/3日\n来週 1\/4月/);
  assert.match(calendar("2028-03-01"), /2\/28月 2\/29火 3\/1水/);
});

test("直近12手を過ぎて分岐しても本人の送信・発言・書込が残る", async () => {
  const fake: Fake = { inbox: [], files: {}, sent: [] };
  const actions = [
    { type: "send_mail", to: S, subject: "相談", body: "来週に\n変更" },
    { type: "send_mail", to: "invalid", subject: "届かなかった件", body: "失敗" },
    { type: "say", to: "佐藤", text: "会場は別館" },
    { type: "write_file", path: "/mnt/shared/予定.txt", content: "予定" },
    ...Array.from({ length: 12 }, () => ({ type: "inbox" })),
  ];
  const a = rig("tanaka", { tanaka: actions.map(action => ({ action, thought: "考え中" })) }, fake);
  for (let i = 0; i < actions.length; i++) await hand(a.rt, i * 60000);
  const b = rig("tanaka", {}, fake);
  b.rt.importState(JSON.parse(JSON.stringify(a.rt.exportState())));
  await hand(b.rt, 1000000);
  const prompt = b.llm.calls[0].prompt;
  assert.ok(prompt.includes("送信済 " + S + " 相談 来週に 変更"));
  assert.match(prompt, /発言→佐藤 会場は別館/);
  assert.match(prompt, /書込 \/mnt\/shared\/予定.txt/);
  assert.doesNotMatch(prompt, /届かなかった件/);
  assert.equal(prompt.match(/考え中/g)?.length, 12);
});

test("古い送信でも再び連絡があった相手を優先し、控えの文字数は増え続けない", () => {
  const history = Array.from({ length: 200 }, (_, t) => ({ t, line: "操作", recipients: [t ? B : S], memo: "送信済 " + (t ? B : S) + " あ".repeat(40) }));
  const { prompt } = buildPrompt({ date: "2026-10-19", now: 300, history, newMailCount: 1,
    newMail: [{ id: "4mRB0t", from: "佐藤 <" + S + ">", subject: "確認" }], heard: [], lastResult: null, browser: null });
  const old = prompt.split("## これまで")[0];
  assert.ok(old.includes(S));
  assert.ok(old.length < 270);
  assert.ok(prompt.includes('新着: id "4mRB0t" 差出人'), "メールの番号は、文字の飾りに見えない形で出す");
});

test("画面の控えには押したボタンと新しい知らせだけを残す", () => {
  const before = '- button "登録" [ref=e1]\n- status: 前の知らせ';
  const click = { type: "click", ref: "e1" } as const;
  assert.equal(actionMemo(click, before, before, "押しました"), "「登録」を押した");
  assert.equal(actionMemo(click, before, before + "\n- alert: 入力不足", "押しました"), "「登録」を押した 表示「- alert: 入力不足」");
  assert.equal(actionMemo(click, '- button "次へ" [ref=e1]', "", "押しました"), undefined);
});

test("reactive: メールも声かけも無ければ、LLM を呼ばずに寝る（active の Actor は考える）", async () => {
  const fake: Fake = { inbox: [], files: {}, sent: [] };
  const z = rig("suzuki", {}, fake);
  assert.deepEqual(await hand(z.rt, 0), { durationMs: 0, idle: true });
  assert.equal(z.llm.calls.length, 0);
  assert.equal(z.ctx.counters.llmCalls, 0);

  const t = rig("tanaka", { tanaka: [{ thought: "メールを見る", action: { type: "inbox" } }] }, fake);
  const r = await hand(t.rt, 0);
  assert.equal(t.llm.calls.length, 1);
  assert.ok(!r.idle);
});

test("reactive: メールが届いたら起きて、読んで返事を書き、finish で寝る。読み終えたメールでは二度と起きない", async () => {
  const fake: Fake = { inbox: [], files: {}, sent: [] };
  const prompts: string[] = [];
  const spy = (a: object) => (req: { prompt: string }) => (prompts.push(req.prompt), a);
  const z = rig(
    "suzuki",
    {
      suzuki: [
        spy({ thought: "読む", action: { type: "read_mail", id: "m1" } }),
        spy({ thought: "返事", action: { type: "send_mail", to: T, subject: "Re: 【報告】案内文", body: "確認しました。ありがとう。" } }),
        spy({ thought: "済んだ", action: { type: "finish" } }),
      ],
    },
    fake,
  );
  assert.equal((await hand(z.rt, 0)).idle, true, "届く前は寝ている");

  fake.inbox.push({ ...request, to: [B] });
  const r1 = await hand(z.rt, 60_000);
  assert.ok(!r1.idle, "起きた");
  assert.ok(z.log.facts.some((f) => f.type === "actor_woke" && f.actor === "suzuki" && f.unread === 1));
  const r2 = await hand(z.rt, 120_000);
  assert.ok(!r2.idle);
  assert.equal(fake.sent.length, 1);
  assert.deepEqual(fake.sent[0].to, [T]);
  assert.deepEqual(z.woken, ["tanaka"], "返事で田中さんを起こす");
  const r3 = await hand(z.rt, 180_000);
  assert.equal(r3.idle, true, "finish で寝る");
  const calls = z.llm.calls.length;
  assert.equal(calls, 3);

  // 読んだメールだけなら、起きない
  assert.equal((await hand(z.rt, 240_000)).idle, true);
  assert.equal(z.llm.calls.length, calls);
  // 新しいメールが届けば、また起きる
  fake.inbox.push({ ...request, id: "m2", subject: "もう一件" });
  await hand(z.rt, 300_000); // 台本は尽きて最後の手（finish）を繰り返す。考えた（LLM を呼んだ）ことだけを見る
  assert.equal(z.llm.calls.length, calls + 1);
  assert.ok(z.log.facts.filter((f) => f.type === "actor_woke").length >= 2, "2 回目も起きた");

  // 2 手目の依頼には、1 手目で読んだ本文が「読んだもの」として載っている
  assert.ok(!prompts[0].includes("読んだもの（"));
  assert.ok(prompts[1].includes("## 読んだもの") && prompts[1].includes("佐藤さんの確認も済みです"));
});

// ---------------------------------------------------------------- Checkpoint（Phase 2b）との合流
test("Checkpoint: 読んだものの控えと reactive の対応中が、取った時の状態に入って、戻した後も続きになる", async () => {
  const fake: Fake = { inbox: [{ ...request, to: [B] }], files: {}, sent: [] };
  const a = rig("suzuki", { suzuki: [{ thought: "読む", action: { type: "read_mail", id: "m1" } }] }, fake);
  await hand(a.rt, 60_000);
  const saved = JSON.parse(JSON.stringify(a.rt.exportState())) as ReturnType<ActorRuntime["exportState"]>;
  assert.equal(saved.engaged, true, "対応の最中");
  assert.equal(saved.readMemory?.length, 1);
  assert.ok(saved.readMemory![0].content.includes("佐藤さんの確認も済みです"));

  // 別のランタイム（戻した先）に入れる。保存した状態の digest と、戻した後の状態の digest が同じ
  const prompts: string[] = [];
  const b = rig("suzuki", { suzuki: [(req: { prompt: string }) => (prompts.push(req.prompt), { thought: "返事", action: { type: "send_mail", to: T, subject: "Re", body: "確認しました" } })] }, fake);
  b.rt.importState(saved);
  assert.ok(compareActorStates({ suzuki: actorDigest(saved) }, { suzuki: b.rt.exportState() }).every((c) => c.ok));
  // 対応の最中のまま戻る: 読み終えたメールしか無くても寝直さず、「起きた」の記録も増やさない。読んだ本文は次の依頼に載る
  const r = await hand(b.rt, 120_000);
  assert.ok(!r.idle);
  assert.equal(b.llm.calls.length, 1);
  assert.ok(!b.log.facts.some((f) => f.type === "actor_woke"));
  assert.ok(prompts[0].includes("## 読んだもの") && prompts[0].includes("佐藤さんの確認も済みです"));
});

test("Checkpoint: 書いている途中で取った控えから戻すと、決め直さずに書き終える", async () => {
  const a = rig("tanaka", { tanaka: [{ thought: "書く", action: { type: "write_file", path: "/mnt/shared/案.md", content: "案内の下書き" } }] }, { inbox: [], files: {}, sent: [] });
  const { durationMs } = await a.rt.takeTurn(0);
  const fake: Fake = { inbox: [], files: {}, sent: [] };
  const b = rig("tanaka", {}, fake);
  const saved = JSON.parse(JSON.stringify(a.rt.exportState())) as ReturnType<ActorRuntime["exportState"]>;
  b.rt.importState(saved);
  assert.deepEqual(actorDigest(b.rt.exportState()), actorDigest(saved));
  await b.rt.takeTurn(durationMs);
  assert.equal(fake.files["/mnt/shared/案.md"], "案内の下書き");
  assert.equal(b.llm.calls.length, 0);
  assert.deepEqual([b.log.steps[0].began, b.log.steps[0].t], [0, durationMs]);
  // 決めた時の観察も、戻した先の記録に残る
  assert.equal(readBlob(b.store, b.log.steps[0].observation!.blob), saved.doing!.observed.text);
});

test("Checkpoint: 2b で取った状態（読んだものの控えも対応中も無い）は、そのまま戻って digest も変わらない", () => {
  const fake: Fake = { inbox: [], files: {}, sent: [] };
  const z = rig("suzuki", {}, fake);
  const old = {
    history: [],
    listedMail: ["m1"],
    readMail: ["m1"],
    discoveredMail: ["m1"],
    lastBrowser: null,
    lastWasBrowser: false,
    lastResult: null,
    lastGui: null,
    steps: 4,
    consecutiveBlocked: 0,
    dwell: { sig: "", count: 0, first: 0 },
    still: { hash: "", count: 0 },
    repeat: { key: "", count: 0 },
    capped: false,
    waited: false,
    notes: ["メモ"],
  };
  z.rt.importState(old);
  const back = z.rt.exportState();
  assert.equal(JSON.stringify(back), JSON.stringify(old), "新しいキーを足さない＝2b の digest のまま");
  assert.ok(compareActorStates({ suzuki: actorDigest(old) }, { suzuki: back }).every((c) => c.ok));
});

test("reactive: wait の時刻に戻ってもまた待つだけなら、待ち続けずに寝る（LLM を使い続けない）", async () => {
  const fake: Fake = { inbox: [{ ...request }], files: {}, sent: [] };
  const z = rig("suzuki", { suzuki: [{ thought: "待つ", action: { type: "wait", minutes: 10 } }] }, fake);
  const first = await hand(z.rt, 0);
  assert.equal(first.idle, undefined);
  assert.equal(first.durationMs, 10 * 60_000, "決めた時刻に、自分で続きを見に戻る");
  assert.equal((await hand(z.rt, 10 * 60_000)).idle, true);
  // 読んでいないメールが残っているので、次はまた起きる（読み忘れのまま寝ない）
  await hand(z.rt, 11 * 60_000);
  assert.equal(z.llm.calls.length, 3);
});

test("作業記憶: 読んだメール・ファイルは直前の 1 手でなくなっても次の手に残る。足したものは何も無い", async () => {
  const fake: Fake = {
    inbox: [{ id: "r1", from: B, to: [T], subject: "依頼", text: "案内文をお願いします。置き場所は共有フォルダー。" }],
    files: { "/mnt/shared/Pleiad利用ガイド.md": "ガイドの本文です" },
    sent: [],
  };
  const prompts: string[] = [];
  const spy = (a: object) => (req: { prompt: string }) => (prompts.push(req.prompt), a);
  const z = rig(
    "tanaka",
    {
      tanaka: [
        spy({ thought: "", action: { type: "read_mail", id: "r1" } }),
        spy({ thought: "", action: { type: "read_file", path: "/mnt/shared/Pleiad利用ガイド.md" } }),
        spy({ thought: "", action: { type: "write_file", path: "/mnt/shared/Pleiad利用ガイド.md", content: "書き換えた内容" } }),
        spy({ thought: "", action: { type: "finish" } }),
      ],
    },
    fake,
  );
  for (let i = 0; i < 4; i++) await hand(z.rt, i * 60_000);
  // 3 手目の時点（直前の結果はファイルの読み取りだけ）でも、最初のメールが残っている
  assert.ok(prompts[2].includes("案内文をお願いします。置き場所は共有フォルダー。"));
  assert.ok(prompts[2].includes("ガイドの本文です"));
  // 書き換えたファイルの控えは、自分が書いた中身に替わる
  assert.ok(prompts[3].includes("書き換えた内容"));
  assert.ok(!prompts[3].match(/### ファイル [^\n]*\nガイドの本文です/), "古い中身を見せない");
  assert.ok(prompts[3].includes("案内文をお願いします。"));
});
