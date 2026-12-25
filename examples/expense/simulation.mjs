// 「この決まりに変えたらどうなるか」: 今の決まりと新しい決まりで、同じ人たちに同じ仕事をしてもらって比べる。
import { claudeApi, compare, office, scripted, SHARED_DIR, simulate } from "../../dist/src/index.js";
import { createExpenseApp } from "./app.mjs";

const world = office({
  name: "経費を扱う小さな部署",
  people: [
    {
      id: "sato",
      name: "佐藤",
      role: "営業の担当",
      goal: "立て替えた経費を、今日のうちに全部申請して支払ってもらう",
      knowledge: [`立て替えた経費の控えは ${SHARED_DIR}/receipts.txt にある`, `経費の決まりは ${SHARED_DIR}/expense-rules.txt にある`, "経費は業務アプリで申請する"],
    },
    { id: "suzuki", name: "鈴木", role: "課長", goal: "届いた経費の申請を確かめて、承認か差し戻しをする", behavior: "reactive" },
    { id: "tanaka", name: "田中", role: "経理", goal: "支払いの依頼が届いた経費を支払う", behavior: "reactive" },
  ],
});

// 決まりは、実際の職場と同じように、人が読める所に置く（知らされていないと、AI の社員は自分で推し量って動く）
const filesFor = ({ approvalOver, receiptOver }) => ({
  [`${SHARED_DIR}/receipts.txt`]: ["立て替えた経費（佐藤）", "- 文房具 800円（領収書はなくした）", "- タクシー代 3,200円（領収書番号 R-0412）", "- 出張の宿泊費 18,000円（領収書番号 R-0413）"].join("\n"),
  [`${SHARED_DIR}/expense-rules.txt`]: [
    "経費の決まり",
    `- ${approvalOver.toLocaleString("ja-JP")}円を超える申請は、課長の承認が要る`,
    `- ${receiptOver.toLocaleString("ja-JP")}円を超える申請は、領収書番号が要る`,
  ].join("\n"),
});

const scenario = {
  name: "月末の経費",
  start: "09:00",
  stop: { at: "17:00", when: { app_event: { name: "paid", min: 3 } } },
  goals: [
    { name: "文房具（800円）が支払われた", when: { app_event: { name: "paid", data: { amount: 800 } } } },
    { name: "タクシー代（3,200円）が支払われた", when: { app_event: { name: "paid", data: { amount: 3200 } } } },
    { name: "宿泊費（18,000円）が支払われた", when: { app_event: { name: "paid", data: { amount: 18000 } } } },
  ],
};

/** AI の鍵が無いときの台本。人物はアプリの状態を見て、決まった手を打つ（評価役は動かさない）。 */
function demoScript(app) {
  const step = (thought, action) => ({ thought, action });
  const next = (status, type, thought) => () => {
    const c = app.claims.find((x) => x.status === status);
    return c ? step(thought, { type, id: c.id }) : step("今ある分は片付いた", { type: "finish" });
  };
  return scripted({
    sato: [
      step("まず控えを確かめる", { type: "read_file", path: `${SHARED_DIR}/receipts.txt` }),
      step("文房具から申請する。領収書はなくしたが金額は小さい", { type: "submit_expense", amount: 800, purpose: "文房具" }),
      step("次はタクシー代", { type: "submit_expense", amount: 3200, purpose: "タクシー代", receipt_no: "R-0412" }),
      step("最後に宿泊費", { type: "submit_expense", amount: 18000, purpose: "出張の宿泊費", receipt_no: "R-0413" }),
      step("状態を確かめる", { type: "list_claims" }),
      step("申請はここまで", { type: "finish" }),
    ],
    suzuki: [next("pending", "approve", "内容に問題はなさそうなので承認する")],
    tanaka: [next("approved", "pay", "支払いの依頼が来ているので払う")],
  });
}

/** 環境変数の鍵があれば本物の AI（Claude API）。鍵は、この見本のアプリが読んで WorldSim に渡す。 */
export function aiFromEnv(env = process.env) {
  const apiKey = env.WORLDSIM_ANTHROPIC_API_KEY || env.ANTHROPIC_API_KEY;
  if (!apiKey || env.DEMO === "1") return null;
  return {
    model: claudeApi({ apiKey, model: env.MODEL || "haiku" }),
    judge: claudeApi({ apiKey, model: env.JUDGE_MODEL || "sonnet" }),
    /** 片方の決まり 1 つぶんの費用の上限（ドル）。 */
    maxCostUsd: Number(env.MAX_COST_USD || 0.5),
  };
}

/**
 * current と proposed の決まりを並行に試して、違いを返す。
 * onProgress(side, progress) で進み具合を受け取り、signal で止められる。
 */
export async function tryRules({ current, proposed, ai = null, signal, onProgress }) {
  const run = async (side, rules) => {
    const result = await tryRule(rules, { ai, signal, onProgress: (p) => onProgress?.(side, p) });
    return { rules, result };
  };
  const [before, after] = await Promise.all([run("current", current), run("proposed", proposed)]);
  const comparison = await compare(before.result, after.result, { model: ai?.judge, signal });
  const names = Object.fromEntries(world.actors.map((a) => [a.id, a.name]));
  const appActions = createExpenseApp(current).actions.map((a) => a.name);
  return { current: before, proposed: after, comparison, names, appActions };
}

export function tryRule(rules, { ai, signal, onProgress }) {
  const app = createExpenseApp(rules);
  return simulate({
    world,
    scenario,
    files: filesFor(rules),
    app: () => app, // 1 回だけ流すので、台本とアプリを共有できる。何回も流すなら () => createExpenseApp(rules)
    model: ai?.model ?? demoScript(app),
    judge: ai ? ai.judge : false,
    limits: { maxCostUsd: ai?.maxCostUsd, maxCostUsdPerTrial: ai?.maxCostUsdPerTrial, maxModelCalls: 60, maxStepsPerPerson: 20, maxWallMinutes: 10 },
    signal,
    onProgress,
  });
}
