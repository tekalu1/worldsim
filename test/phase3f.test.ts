// Phase 3f: 終わりの条件を「伝達」（メールでも、その場の発言でも）で数える。facts の say を控えにする。mail_exists は前のまま。
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { evalCondition, mailOrderFromFacts, needsMailBodies, needsSays, saysFromFacts, type CondEnv, type FactLike, type MessageRec } from "../src/core/conditions.ts";
import { loadScenario, loadWorld, parseScenario } from "../src/load.ts";
import type { Condition } from "../src/core/schema.ts";

const world = loadWorld(path.resolve("worlds/pleiad_team.yaml")).world;
const addrOf = (id: string) => {
  const a = world.actors.find((x) => x.id === id);
  return a ? world.infrastructure.workstations[a.workstation].mail : undefined;
};
const T = addrOf("tanaka")!;
const S = addrOf("sato")!;
const B = addrOf("suzuki")!;
const files = [
  { path: "/mnt/shared/定例会議案内文_下書き.md", fresh: true },
  { path: "/mnt/shared/Pleiad利用ガイド.md", fresh: false },
];

/** facts の 1 行を作る（say と mail_sent だけ）。 */
const say = (id: string, actor: string, heard_by: string[], text: string): FactLike => ({ id, type: "say", actor, heard_by, text });
const sent = (id: string, mail_id: string): FactLike => ({ id, type: "mail_sent", mail_id });
/** facts の並びから控えを作る。メールは mails の中から mail_sent の並び順で t を付ける（実走・再評価と同じ作り方）。 */
function envOf(facts: FactLike[], mails: Omit<MessageRec, "t" | "via">[] = []): CondEnv {
  const order = mailOrderFromFacts(facts);
  return {
    files,
    messages: [...mails.map((m) => ({ ...m, via: "mail" as const, t: order.get(m.id) ?? -1e15 })), ...saysFromFacts(facts, addrOf)],
  };
}
const mailRec = (id: string, from: string, to: string, body: string) => ({ id, from, to: [to], subject: "件名", body });

// first_task 系の終わりの条件（scenarios/first_task.yaml と同じもの）
const stop = loadScenario(path.resolve("scenarios/first_task.yaml"), world).stop.when!;
const ASK = "佐藤さん、/mnt/shared/定例会議案内文_下書き.md に置きました。見てもらえますか";
const OK = "確認しました。日付も議題も問題ありません";
const REPORT = "鈴木部長 / 下書きは /mnt/shared/定例会議案内文_下書き.md です。佐藤さんに確認してもらいました";

test("伝達: メールでの確認（依頼・返事・報告がすべてメール）で満たす", () => {
  const facts = [sent("f1", "m1"), sent("f2", "m2"), sent("f3", "m3")];
  const env = envOf(facts, [mailRec("m1", T, S, ASK), mailRec("m2", S, T, OK), mailRec("m3", T, B, REPORT)]);
  assert.equal(evalCondition(stop, env), true);
});

test("伝達: 口頭での確認（依頼と返事が発言、報告がメール）で満たす。facts の heard_by を宛先とみなす", () => {
  const facts = [say("f1", "tanaka", ["sato"], ASK), say("f2", "sato", ["tanaka"], OK), sent("f3", "m3")];
  const env = envOf(facts, [mailRec("m3", T, B, REPORT)]);
  assert.equal(evalCondition(stop, env), true);
  // 依頼はメール・返事は発言、のように混ざってもよい
  const mixed = envOf([sent("f1", "m1"), say("f2", "sato", ["tanaka"], OK), sent("f3", "m3")], [mailRec("m1", T, S, ASK), mailRec("m3", T, B, REPORT)]);
  assert.equal(evalCondition(stop, mixed), true);
});

test("伝達: 別の人への発言（田中さんに声が届いていない）は確認に数えない", () => {
  const facts = [say("f1", "tanaka", ["sato"], ASK), say("f2", "sato", ["suzuki"], OK), sent("f3", "m3")];
  assert.equal(evalCondition(stop, envOf(facts, [mailRec("m3", T, B, REPORT)])), false);
});

test("伝達: 依頼より前の発言（朝の雑談など）は確認に数えない", () => {
  const facts = [say("f1", "sato", ["tanaka"], "おはようございます。受信箱を確認しました"), say("f2", "tanaka", ["sato"], ASK), sent("f3", "m3")];
  assert.equal(evalCondition(stop, envOf(facts, [mailRec("m3", T, B, REPORT)])), false);
  // 返事が報告より後なら、まだ終わらない
  const late = [say("f1", "tanaka", ["sato"], ASK), sent("f2", "m3"), say("f3", "sato", ["tanaka"], OK)];
  assert.equal(evalCondition(stop, envOf(late, [mailRec("m3", T, B, REPORT)])), false);
});

test("伝達: 中身の違う発言（新しい下書きに触れない依頼・報告）では満たさない", () => {
  const vague = [say("f1", "tanaka", ["sato"], "佐藤さん、ちょっといいですか"), say("f2", "sato", ["tanaka"], OK), sent("f3", "m3")];
  assert.equal(evalCondition(stop, envOf(vague, [mailRec("m3", T, B, REPORT)])), false, "依頼が下書きに触れていない");
  const oldFile = [say("f1", "tanaka", ["sato"], "Pleiad利用ガイド.md を見てください"), say("f2", "sato", ["tanaka"], OK), sent("f3", "m3")];
  assert.equal(evalCondition(stop, envOf(oldFile, [mailRec("m3", T, B, REPORT)])), false, "最初からあったファイルは数えない");
  const noFileReport = [say("f1", "tanaka", ["sato"], ASK), say("f2", "sato", ["tanaka"], OK), sent("f3", "m3")];
  assert.equal(evalCondition(stop, envOf(noFileReport, [mailRec("m3", T, B, "確認が済みました")])), false, "報告が下書きに触れていない");
  // 部長への報告を口頭でしても、部長に声が届いていれば報告に数える（手段は問わない）
  const oral = [say("f1", "tanaka", ["sato"], ASK), say("f2", "sato", ["tanaka"], OK), say("f3", "tanaka", ["suzuki"], REPORT)];
  assert.equal(evalCondition(stop, envOf(oral)), true);
});

test("伝達: 独り言（だれにも声が届いていない）は確認に数えない", () => {
  const facts = [say("f1", "tanaka", ["sato"], ASK), say("f2", "sato", [], OK), sent("f3", "m3")];
  assert.equal(evalCondition(stop, envOf(facts, [mailRec("m3", T, B, REPORT)])), false);
  assert.deepEqual(saysFromFacts([say("f1", "sato", [], OK)], addrOf)[0].to, []);
});

test("伝達: via で手段を絞れる。発言には件名が無いので subject の条件には合わない", () => {
  const facts = [say("f1", "sato", ["tanaka"], OK), sent("f2", "m2")];
  const env = envOf(facts, [mailRec("m2", S, T, OK)]);
  const c = (p: object): Condition => ({ message_exists: { from: S, to: T, ...p } });
  assert.equal(evalCondition(c({ via: "say" }), envOf([facts[0]])), true);
  assert.equal(evalCondition(c({ via: "mail" }), envOf([facts[0]])), false);
  assert.equal(evalCondition(c({ via: "mail" }), env), true);
  assert.equal(evalCondition(c({ subject: "件名" }), envOf([facts[0]])), false);
  assert.equal(evalCondition(c({ body_contains: ["問題ありません"] }), envOf([facts[0]])), true);
  // 発言しか見ない条件なら、メールの本文を取りに行かなくてよい
  assert.equal(needsMailBodies({ message_exists: { via: "say", from: S, body_contains: ["OK"] } }), false);
  assert.equal(needsSays({ message_exists: { via: "mail", from: S } }), false);
  assert.equal(needsSays(stop), true);
});

test("mail_exists の互換: 発言は数えない。前の first_task の YAML も読めて、メールだけで前と同じに当たる", () => {
  // Phase 3e までの first_task の終わりの条件（そのままの YAML）
  const oldYaml = `
name: old
start: "09:00"
stop:
  at: "11:00"
  when:
    all:
      - new_files: { dir: /mnt/shared, min: 1 }
      - mail_exists:
          from: tanaka@example.test
          to: suzuki@example.test
          body_mentions_file: { dir: /mnt/shared, new_only: true }
          after: { from: sato@example.test, to: tanaka@example.test }
`;
  const oldStop = parseScenario(parse(oldYaml), world).stop.when!;
  assert.ok("all" in oldStop && oldStop.all.some((x) => "mail_exists" in x));
  const oral = [say("f1", "tanaka", ["sato"], ASK), say("f2", "sato", ["tanaka"], OK), sent("f3", "m3")];
  assert.equal(evalCondition(oldStop, envOf(oral, [mailRec("m3", T, B, REPORT)])), false, "mail_exists は口頭の確認を数えない（前のまま）");
  const byMail = [sent("f2", "m2"), sent("f3", "m3")];
  assert.equal(evalCondition(oldStop, envOf(byMail, [mailRec("m2", S, T, OK), mailRec("m3", T, B, REPORT)])), true);
  // after の発言も数えない
  const c: Condition = { mail_exists: { from: T, to: B, after: { from: S, to: T } } };
  assert.equal(evalCondition(c, envOf(oral, [mailRec("m3", T, B, REPORT)])), false);
});

test("伝達の順番: メールは facts の mail_sent の並び、発言は facts の並びで比べる。facts に無いメール（分岐の親で送ったもの）は先に置く", () => {
  const facts = [sent("f1", "m1"), say("f2", "sato", ["tanaka"], OK), sent("f3", "m3")];
  const order = mailOrderFromFacts(facts);
  assert.equal(order.get("m1"), 0);
  assert.equal(order.get("m3"), 2);
  assert.equal(saysFromFacts(facts, addrOf)[0].t, 1);
  assert.equal(saysFromFacts(facts, addrOf)[0].from, S, "話した人は Workstation のアドレスに読み替える");
  const env = envOf([say("f1", "sato", ["tanaka"], OK), sent("f2", "m3")], [mailRec("parent", T, S, ASK), mailRec("m3", T, B, REPORT)]);
  assert.equal(evalCondition(stop, env), true, "親で送った依頼は、この試行のどの伝達よりも前");
});

test("読み込み: 伝達の条件のアドレスの綴りの誤り・発言に件名・World の外の人の発言は落とす", () => {
  const sc = (when: unknown) => parseScenario({ name: "s", start: "09:00", stop: { at: "11:00", when } }, world);
  assert.throws(() => sc({ message_exists: { from: T, to: B, after: { from: "sato@example.tset" } } }), /sato@example\.tset は World にも events にも出てこない/);
  assert.throws(() => sc({ message_exists: { via: "say", from: S, subject: "確認" } }), /発言には件名が無い/);
  const withOutsider = parseScenario(
    { name: "s", start: "09:00", events: [{ id: "e", type: "external", at: "09:00", action: { kind: "mail", from: "it@example.test", to: [T], subject: "s", body: "b" } }], stop: { at: "11:00", when: { message_exists: { from: "it@example.test" } } } },
    world,
  );
  assert.ok(withOutsider.stop.when);
  assert.throws(
    () => parseScenario({ name: "s", start: "09:00", events: [{ id: "e", type: "external", at: "09:00", action: { kind: "mail", from: "it@example.test", to: [T], subject: "s", body: "b" } }], stop: { at: "11:00", when: { message_exists: { via: "say", from: "it@example.test" } } } }, world),
    /World の誰のものでもない/,
  );
  assert.throws(() => sc({ message_exists: { from: T, by: "mail" } }), /by|Unrecognized/i, "知らない項目は落とす");
});
