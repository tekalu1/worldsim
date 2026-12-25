// 見本の業務アプリ: 経費の申請・承認・支払い。決まり（rules）を設定できる。
// WorldSim に組み込むのに書くのは、この actions だけ。画面は通さず、アプリの操作をそのまま人物の手にする。
// ふだんのアプリなら、run の中で自分の業務ロジックを（試し用のデータに対して）呼ぶ。

const yen = (n) => `${n.toLocaleString("ja-JP")}円`;
const STATUS = { pending: "承認待ち", approved: "支払い待ち", rejected: "差し戻し", paid: "支払い済み" };

/**
 * rules.approvalOver: この金額を超える申請は、課長の承認が要る。
 * rules.receiptOver: この金額を超える申請は、領収書番号が要る。
 */
export function createExpenseApp(rules) {
  const claims = [];
  // 領収書番号も出す。出ないと、承認する人が番号を確かめられない。
  // 無いときは、決まりの上で不要なことも添える（「なし」だけだと、承認する人が不備と読んで差し戻す）
  const receipt = (c) => c.receipt_no || `なし（${yen(rules.receiptOver)}以下は不要）`;
  // 承認の記録も出す。出ないと、経理が承認を確かめられず、申請者は「承認の前に払われた」と疑って手を止める
  const approval = (c) => (c.approval ? `（${c.approval}）` : "");
  const line = (c) => `${c.id} ${c.by} ${yen(c.amount)} ${c.purpose}（領収書番号: ${receipt(c)}） [${STATUS[c.status]}]${approval(c)}`;
  const find = (id, status) => claims.find((c) => c.id === id && c.status === status);
  const idParam = { id: { type: "string", description: "申請の番号（C1 など）" } };

  return {
    claims,
    description: "経費の申請・承認・支払いをする業務アプリ",
    actions: [
      {
        name: "submit_expense",
        description: "経費を申請する",
        people: ["sato"],
        params: {
          amount: { type: "number", description: "金額（円）" },
          purpose: { type: "string", description: "何の支払いか" },
          receipt_no: { type: "string", optional: true, description: "領収書番号" },
        },
        seconds: 180,
        async run({ amount, purpose, receipt_no }, ctx) {
          if (!(amount > 0)) return { ok: false, message: "金額は 1 円以上で入れてください" };
          if (amount > rules.receiptOver && !receipt_no) {
            return { ok: false, message: `${yen(rules.receiptOver)}を超える申請には領収書番号が必要です` };
          }
          const needsApproval = amount > rules.approvalOver;
          const claim = { id: `C${claims.length + 1}`, by: ctx.actor.name, amount, purpose, receipt_no, status: needsApproval ? "pending" : "approved", approval: needsApproval ? "" : "承認は不要" };
          claims.push(claim);
          if (needsApproval) await ctx.notify("suzuki", `承認の依頼 ${claim.id}`, `${line(claim)}\n承認か差し戻しをお願いします。`);
          else await ctx.notify("tanaka", `支払いの依頼 ${claim.id}`, `${line(claim)}\n支払いをお願いします。`);
          return {
            message: `${claim.id} を申請しました（${needsApproval ? "課長の承認待ち" : "承認は不要。経理の支払い待ち"}）`,
            events: [{ name: "submitted", data: { claim: claim.id, amount } }],
          };
        },
      },
      {
        name: "list_claims",
        description: "経費の申請の一覧と、それぞれの状態を見る",
        run: () => (claims.length ? claims.map(line).join("\n") : "申請はまだありません"),
      },
      {
        name: "approve",
        description: "承認待ちの申請を承認する",
        people: ["suzuki"],
        params: idParam,
        seconds: 120,
        async run({ id }, ctx) {
          const c = find(id, "pending");
          if (!c) return { ok: false, message: `${id} は承認待ちではありません` };
          c.status = "approved";
          c.approval = `${ctx.actor.name}が ${ctx.time} に承認`;
          await ctx.notify("tanaka", `支払いの依頼 ${c.id}`, `${line(c)}\n支払いをお願いします。`);
          return { message: `${c.id} を承認しました`, events: [{ name: "approved", data: { claim: c.id, amount: c.amount } }] };
        },
      },
      {
        name: "reject",
        description: "承認待ちの申請を差し戻す",
        people: ["suzuki"],
        params: { ...idParam, reason: { type: "string", description: "差し戻す理由" } },
        async run({ id, reason }, ctx) {
          const c = find(id, "pending");
          if (!c) return { ok: false, message: `${id} は承認待ちではありません` };
          c.status = "rejected";
          await ctx.notify("sato", `差し戻し ${c.id}`, `${line(c)}\n理由: ${reason}`);
          return { message: `${c.id} を差し戻しました`, events: [{ name: "rejected", data: { claim: c.id, amount: c.amount } }] };
        },
      },
      {
        name: "pay",
        description: "支払い待ちの申請を支払う",
        people: ["tanaka"],
        params: idParam,
        seconds: 120,
        async run({ id }, ctx) {
          const c = find(id, "approved");
          if (!c) return { ok: false, message: `${id} は支払い待ちではありません` };
          c.status = "paid";
          await ctx.notify("sato", `支払いました ${c.id}`, line(c));
          return { message: `${c.id} を支払いました`, events: [{ name: "paid", data: { claim: c.id, amount: c.amount } }] };
        },
      },
    ],
  };
}
