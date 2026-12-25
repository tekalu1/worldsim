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

const DRAFT = "/mnt/shared/定例会議案内_下書き.md";

export function demoScripts(): Record<string, ((req: LlmRequest) => object)[]> {
  const a = (thought: string, action: object) => () => ({ thought, action });
  return {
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
