// 配線確認用の台本（LLM なし）。World/Scenario の first_task に沿って、メール・共有フォルダー・ブラウザーの Driver を一通り通す。
// Pleiad の画面の中身は触らない（開いて見るだけ）。実際の画面の操作は本物の LLM の Run で確かめる。
import type { LlmRequest } from "./types.ts";

/** 直前の操作の結果（inbox の一覧）から、件名が re に合うメールの id を拾う。 */
export function pickMailId(prompt: string, re: RegExp): string {
  for (const m of prompt.matchAll(/^- \[([^\]\s]+)\] .*?件名: (.*)$/gm)) if (re.test(m[2])) return m[1];
  return "unknown";
}

export function pickUrl(prompt: string): string {
  return /(https?:\/\/[^\s)]+\?token=[A-Za-z0-9._~-]+)/.exec(prompt)?.[1] ?? "http://pleiad:7420/";
}

/** いまのブラウザーの画面の要約から、re に合う行の ref を拾う。 */
export function pickRef(prompt: string, re: RegExp): string {
  for (const line of prompt.slice(prompt.lastIndexOf("## ブラウザーの画面")).split("\n")) {
    const ref = re.test(line) ? /\[ref=((?:f\d+)?e\d+)\]/.exec(line)?.[1] : undefined;
    if (ref) return ref;
  }
  return "unknown";
}

const DRAFT = "/mnt/shared/定例会議案内_下書き.md";
/** 課題管理の見本（worlds/redmine_office.yaml）の画面。 */
const TRACKER = "http://tracker:3000";

export function demoScripts(scenario?: string): Record<string, ((req: LlmRequest) => object)[]> {
  const a = (thought: string, action: object) => () => ({ thought, action });
  if (scenario === "spreadsheet_task") return {
    tanaka: [
      a("購入リストを開く", { type: "gui_open", target: "/mnt/shared/supplies_october.ods" }),
      a("単価の欄を見る", { type: "gui_look", query: "A1:D8" }),
      (r) => ({
        thought: "モニターアームの単価を選ぶ",
        action: { type: "gui_click", ref: /cell C3 .*\[ref=(a\d+)\]/.exec(r.prompt)?.[1] ?? "unknown" },
      }),
      a("単価を直す", { type: "gui_type", text: "5800" }),
      a("確定する", { type: "gui_key", key: "Enter" }),
      a("保存する", { type: "gui_save" }),
      a("単価と合計を見る", { type: "gui_look", query: "C3:D7" }),
      (r) => {
        const total = /cell D7 "(\d+)"/.exec(r.prompt)?.[1];
        if (!total || !/cell C3 "5800"/.test(r.prompt)) throw new Error("保存後の単価と合計を確認できません");
        return {
          thought: "部長に報告する",
          action: {
            type: "send_mail",
            to: ["suzuki@example.test"],
            subject: "備品購入リストの修正",
            body: "モニターアームの単価を5,800円に直しました。合計は" + total + "円です。",
          },
        };
      },
      a("終わり", { type: "finish" }),
    ],
  };
  /** 画面の部品を選んで操作する手。 */
  const on = (thought: string, re: RegExp, action: object) => (r: LlmRequest) => ({ thought, action: { ...action, ref: pickRef(r.prompt, re) } });
  /** ログインの画面の手。分岐の先ではログインしたままで欄が無いので、画面を見るだけにする。 */
  const login = (thought: string, re: RegExp, action: object) => (r: LlmRequest) => {
    const ref = pickRef(r.prompt, re);
    return { thought, action: ref === "unknown" ? { type: "look" } : { ...action, ref } };
  };
  return {
    // redmine_ticket は部長への報告で止まる。redmine_upgrade はその先（版の入れ替え・権限の変更の後）まで進む
    kato: [
      a("依頼が来るまで待つ", { type: "wait", minutes: 10 }),
      a("メールを見る", { type: "inbox" }),
      (r) => ({ thought: "依頼を読む", action: { type: "read_mail", id: pickMailId(r.prompt, /プロジェクター/) } }),
      a("窓口を開く", { type: "goto", url: `${TRACKER}/login` }),
      login("ログイン ID を入れる", /textbox "ログインID/, { type: "fill", text: "kato" }),
      login("パスワードを入れる", /textbox "パスワード/, { type: "fill", text: "kato-pass-2026" }),
      login("ログインする", /button "ログイン"/, { type: "click" }),
      a("新しいチケットの画面を開く", { type: "goto", url: `${TRACKER}/projects/office/issues/new` }),
      on("種類を選ぶ", /combobox "トラッカー/, { type: "select", option: "サポート" }),
      on("題名を書く", /textbox "題名/, { type: "fill", text: "大会議室のプロジェクターが映らない" }),
      on("作成する", /button "作成"/, { type: "click" }),
      a("返事を待つ", { type: "wait", minutes: 30 }),
      a("メールを見る", { type: "inbox" }),
      (r) => ({ thought: "返事を読む", action: { type: "read_mail", id: pickMailId(r.prompt, /Re:/) } }),
      a("部長に報告する", {
        type: "send_mail",
        to: ["suzuki@example.test"],
        subject: "会議室のプロジェクターの件（窓口に登録しました）",
        body: "鈴木部長\n\n困りごと窓口に登録しました。情報システムの中村さんが確認します。\n\n加藤",
      }),
      a("次の連絡を待つ", { type: "wait", minutes: 30 }),
      a("メールを見る", { type: "inbox" }),
      (r) => ({ thought: "連絡を読む", action: { type: "read_mail", id: pickMailId(r.prompt, /状態の更新/) } }),
      a("チケットを開く", { type: "goto", url: `${TRACKER}/issues/1` }),
      on("編集する", /link "編集"/, { type: "click" }),
      on("状態を選ぶ", /combobox "ステータス/, { type: "select", option: "解決" }),
      on("送信する", /button "送信"/, { type: "click" }),
      a("部長に報告する", {
        type: "send_mail",
        to: ["suzuki@example.test"],
        subject: "会議室のプロジェクターの件（解決にしました）",
        body: "鈴木部長\n\n窓口の状態を解決にしました。\n\n加藤",
      }),
      // 権限が外れた後の編集の画面（状態の欄が無くなる）
      a("編集の画面をもう一度開く", { type: "goto", url: `${TRACKER}/issues/1/edit` }),
      a("終わり", { type: "finish" }),
    ],
    nakamura: [
      a("メールを見る", { type: "inbox" }),
      (r) => ({ thought: "窓口の通知を読む", action: { type: "read_mail", id: pickMailId(r.prompt, /#1\]/) } }),
      a("加藤さんに返事をする", {
        type: "send_mail",
        to: ["kato@example.test"],
        subject: "Re: 大会議室のプロジェクターの件",
        body: "加藤さん\n\n窓口の登録を見ました。金曜までに確認します。\n\n中村",
      }),
      a("終わり", { type: "finish" }),
    ],
    tanaka: [
      a("まずメールを見る", { type: "inbox" }),
      (r) => ({ thought: "お知らせを読む", action: { type: "read_mail", id: pickMailId(r.prompt, /Pleiad/) } }),
      (r) => ({ thought: "URL を開いてみる", action: { type: "goto", url: pickUrl(r.prompt) } }),
      a("画面を見る", { type: "look" }),
      a("依頼が来るまで待つ", { type: "wait", minutes: 10 }),
      a("メールを見る", { type: "inbox" }),
      (r) => ({ thought: "依頼を読む", action: { type: "read_mail", id: pickMailId(r.prompt, /定例会議/) } }),
      a("下書きを共有フォルダーに置く", {
        type: "write_file",
        path: DRAFT,
        content: "来週の定例会議のご案内\n\n日時: 来週月曜 10:00〜11:00\n場所: 大会議室\n議題: ①上期の振り返り ②新しいツール Pleiad の運用 ③次の四半期の計画\n",
      }),
      a("佐藤さんに確認を頼む", {
        type: "send_mail",
        to: ["sato@example.test"],
        subject: "下書きの確認のお願い",
        body: `佐藤さん\n\n来週の定例会議の案内文の下書きを ${DRAFT} に置きました。内容を確認してもらえますか。\n\n田中`,
      }),
      a("返事を待つ", { type: "wait", minutes: 30 }),
      a("メールを見る", { type: "inbox" }),
      (r) => ({ thought: "返事を読む", action: { type: "read_mail", id: pickMailId(r.prompt, /Re:/) } }),
      a("部長に報告する", {
        type: "send_mail",
        to: ["suzuki@example.test"],
        subject: "来週の定例会議の案内文（確認済み）",
        body: `鈴木部長\n\n案内文の下書きを作り、佐藤さんに確認してもらいました。${DRAFT} にあります。\n\n田中`,
      }),
      a("終わり", { type: "finish" }),
    ],
    sato: [
      a("まずメールを見る", { type: "inbox" }),
      (r) => ({ thought: "お知らせを読む", action: { type: "read_mail", id: pickMailId(r.prompt, /Pleiad/) } }),
      a("頼まれるまで待つ", { type: "wait", minutes: 120 }),
      a("メールを見る", { type: "inbox" }),
      (r) => ({ thought: "確認の依頼を読む", action: { type: "read_mail", id: pickMailId(r.prompt, /確認/) } }),
      a("共有フォルダーを見る", { type: "ls", path: "/mnt/shared" }),
      a("下書きを読む", { type: "read_file", path: DRAFT }),
      a("返事をする", {
        type: "send_mail",
        to: ["tanaka@example.test"],
        subject: "Re: 下書きの確認のお願い",
        body: "田中さん\n\n下書きを読みました。日時・場所・議題とも依頼のとおりです。このまま使って大丈夫です。\n\n佐藤",
      }),
      a("終わり", { type: "finish" }),
    ],
  };
}
