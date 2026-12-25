// Pleiad の画面と代役の AI に固有の、摩擦の原因の鍵の規則。
import { allOf as all, type CauseHints } from "../core/cause-key.ts";

/** オンボーディングのモーダル（ようこそダイアログ）。画面確認の理由にしか出てこないこともあるので、理由も見る。 */
const WELCOME = /onboardingdialog|ようこそダイアログ|ようこそ画面|ようこそ」|ウェルカムダイアログ|welcomedialog|pleiadへようこそ/;

export const PLEIAD_CAUSE_HINTS: CauseHints = {
  rules: [
    { rule: "send-button-covered", subject: "pleiad.composer", element: "send_button", mechanism: "covered", test: all(/送信ボタン/, /隠|遮|重な|click_intercepted|intercept/) },
    { rule: "message-input-covered", subject: "pleiad.composer", element: "message_input", mechanism: "covered", test: all(/入力欄/, /隠|遮|重な|覆|click_intercepted|intercept/) },
    { rule: "login-guidance", subject: "pleiad.login", element: "login_button", mechanism: "guidance_missing", test: (t) => /未ログイン|ログイン方法|ログインの流れ|ログイン手順/.test(t) },
    { after: "mail-id-lookup", rule: "ai-notation", subject: "ai_standin", element: "draft_notation", mechanism: "unwanted_notation", test: (t) => /pleiad作成|作成注記/.test(t) },
    { after: "mail-id-lookup", rule: "ai-draft-content", subject: "ai_standin", element: "draft_content", mechanism: "wrong_or_missing_details", test: (t) => /プレースホルダ|【未定】|日付.*(食い違|違い)|推測.*日付|依頼外|依頼に無い/.test(t) },
  ],
  dialog: {
    rule: "welcome-modal",
    subject: "pleiad.onboarding_dialog",
    element: "background_controls",
    mechanism: "modal_blocks_input",
    match: (t) => WELCOME.test(t) || (/ようこそ|welcome/.test(t) && /ダイアログ|モーダル|dialog|modal/.test(t)),
    covers: ["send-button-covered", "message-input-covered"],
  },
};
