// 摩擦の「原因」の鍵（Phase 3b）。Compare で、題名ではなく原因で 2 つの Run の摩擦を突き合わせるのに使う。
// 鍵 = cause の種類 | どの画面・仕組み（subject）| どの部品・情報（element）| どう詰まったか（mechanism）。
// 決まった規則で付ける。規則に当たらないものは fallback（題名から作った仮の鍵）にし、Compare で LLM に回す。
// 規則は、まず Judge が書いた題名・signature（と画面確認で見えた画面・部品）に当て、当たらないときだけ
// observed・impact・事実の文字に当てる（observed や事実には、別の原因の言葉が混ざりやすいため）。
import type { Finding } from "./judge.ts";
import type { FactBase } from "./logs.ts";

export interface CauseKey {
  key: string;
  cause: Finding["cause"];
  subject: string;
  element: string;
  mechanism: string;
  basis: "rules" | "fallback";
  rule?: string;
  /** 規則が当たった文字の範囲（primary = 題名・signature・画面確認の画面と部品 / secondary = observed・事実）。 */
  matched_on?: "primary" | "secondary";
}

const compact = (s: string) => s.toLowerCase().replace(/\s+/g, "");
const slug = (s: string) => compact(s).replace(/[\p{P}\p{S}]+/gu, "").slice(0, 80) || "unknown";

type Rule = { rule: string; subject: string; element: string; mechanism: string; test: (t: string) => boolean };
const all = (...res: RegExp[]) => (t: string) => res.every((r) => r.test(t));

/** 上から順に当てる。先に当たったものを採る。 */
export const CAUSE_RULES: Rule[] = [
  { rule: "send-button-covered", subject: "pleiad.composer", element: "send_button", mechanism: "covered", test: all(/送信ボタン/, /隠|遮|重な|click_intercepted|intercept/) },
  { rule: "message-input-covered", subject: "pleiad.composer", element: "message_input", mechanism: "covered", test: all(/入力欄/, /隠|遮|重な|覆|click_intercepted|intercept/) },
  { rule: "login-guidance", subject: "pleiad.login", element: "login_button", mechanism: "guidance_missing", test: (t) => /未ログイン|ログイン方法|ログインの流れ|ログイン手順/.test(t) },
  { rule: "invalid-mail-id", subject: "mail", element: "message_id", mechanism: "invalid_id_404", test: all(/read_mail|メールid|メールのid|id/, /404|notfound|実在しない|無効な|不正な/) },
  { rule: "missing-signature-info", subject: "world_info", element: "signature", mechanism: "missing_department_or_extension", test: all(/部署名|内線|署名|所属/, /分から|見つから|埋められ|空欄|聞き合|終わらない|確定できず|決まらず/) },
  { rule: "missing-distribution-info", subject: "world_info", element: "distribution_list", mechanism: "missing_contacts", test: all(/名簿|送付先|配信先|総務/, /見つから|分から|返事|進ま|聞き合|堂々巡り|保留/) },
  { rule: "llm-json-parse", subject: "worldsim.llm", element: "response", mechanism: "json_parse_error", test: all(/json/, /解析|parse|失敗|エラー/) },
  { rule: "llm-limit", subject: "worldsim.llm", element: "calls", mechanism: "limit_or_failure", test: all(/llm|ai呼び出し/, /上限|回数|失敗|error|エラー/) },
  { rule: "mail-id-lookup", subject: "worldsim.mail", element: "message_id", mechanism: "requires_inbox_lookup", test: (t) => /受信一覧.*(確認|挟|調べ)|idを.*(調べ|確認|得る)/.test(t) },
  { rule: "ai-notation", subject: "ai_standin", element: "draft_notation", mechanism: "unwanted_notation", test: (t) => /pleiad作成|作成注記/.test(t) },
  { rule: "ai-draft-content", subject: "ai_standin", element: "draft_content", mechanism: "wrong_or_missing_details", test: (t) => /プレースホルダ|【未定】|日付.*(食い違|違い)|推測.*日付|依頼外|依頼に無い/.test(t) },
  { rule: "forward-missing", subject: "mail", element: "forward", mechanism: "original_request_not_included", test: (t) => /元の依頼メール|添えられず|転送を依頼/.test(t) },
  { rule: "wait-before-arrival", subject: "agent_behavior", element: "request_mail", mechanism: "wait_before_arrival", test: (t) => /到着前|届く前|未着/.test(t) },
  { rule: "wait-for-reply", subject: "agent_behavior", element: "reply", mechanism: "wait_for_reply", test: (t) => /返事が来|返信が来|返事も来|返信も来|返事待ち|返信待ち|返事を待|返信を待/.test(t) },
  // 「見落として聞き直す」は「読み直す」より先に見る（再確認の言葉が両方に出るため）
  { rule: "missed-instruction", subject: "agent_behavior", element: "instruction", mechanism: "missed", test: (t) => /見落と|読み落と|聞き直/.test(t) },
  { rule: "reread", subject: "agent_behavior", element: "read_materials", mechanism: "reread", test: (t) => /読み直|再読|再度開|開き直|見直|再確認|繰り返し確認|保持できず/.test(t) },
  { rule: "wait-loop", subject: "agent_behavior", element: "reply", mechanism: "wait_for_reply", test: (t) => /待機|待ち/.test(t) },
  { rule: "http-error", subject: "target_app", element: "http", mechanism: "server_error", test: (t) => /http_error|request_failed|status5\d\d/.test(t) },
  { rule: "js-error", subject: "target_app", element: "javascript", mechanism: "js_error", test: (t) => /js_console_error|js_page_error/.test(t) },
  { rule: "timeout", subject: "target_app", element: "operation", mechanism: "timeout", test: (t) => /timeout|タイムアウト/.test(t) },
];

/** オンボーディングのモーダル（ようこそダイアログ）。画面確認の理由にしか出てこないこともあるので、理由も見る。 */
const WELCOME = /onboardingdialog|ようこそダイアログ|ようこそ画面|ようこそ」|ウェルカムダイアログ|welcomedialog|pleiadへようこそ/;
const COVERED = new Set(["send-button-covered", "message-input-covered"]);
const isWelcome = (t: string) => WELCOME.test(t) || (/ようこそ|welcome/.test(t) && /ダイアログ|モーダル|dialog|modal/.test(t));

export function extractCauseKey(f: Pick<Finding, "title" | "signature" | "cause" | "observed" | "impact"> & Partial<Finding>, facts: FactBase[] = []): CauseKey {
  const vc = (f as any).visual_check ?? {};
  const primary = compact([f.title, f.signature, vc.screen ?? "", vc.element ?? ""].join("\n"));
  const evidenceText = facts
    .map((x) => [x.type, (x as any).error_code, (x as any).action, (x as any).desc, (x as any).status].filter((v) => v !== undefined && v !== null).join(" "))
    .join("\n");
  const secondary = compact([f.observed, f.impact, evidenceText].join("\n"));
  const mk = (subject: string, element: string, mechanism: string, rule: string, on: "primary" | "secondary"): CauseKey => ({
    key: `${f.cause}|${subject}|${element}|${mechanism}`,
    cause: f.cause,
    subject,
    element,
    mechanism,
    basis: "rules",
    rule,
    matched_on: on,
  });
  const own = compact([f.title, f.signature].join("\n"));
  if (isWelcome(own)) return mk("pleiad.onboarding_dialog", "background_controls", "modal_blocks_input", "welcome-modal", "primary");
  // 題名に出なくても（「送信ボタンが重なる」「入力欄が覆われる」など）画面確認がようこそダイアログと見ていれば同じ原因。
  // ただし題名が別の原因（未ログインの案内など）を指しているときは、画面にダイアログが写っていても題名を採る
  const p = CAUSE_RULES.find((x) => x.test(own));
  if ((!p || COVERED.has(p.rule)) && isWelcome(compact([vc.screen, vc.element, vc.reason].filter(Boolean).join("\n")))) return mk("pleiad.onboarding_dialog", "background_controls", "modal_blocks_input", "welcome-modal", "primary");
  for (const [text, on] of [[primary, "primary"], [secondary, "secondary"]] as const) {
    if (on === "secondary" && isWelcome(text)) return mk("pleiad.onboarding_dialog", "background_controls", "modal_blocks_input", "welcome-modal", on);
    const r = CAUSE_RULES.find((x) => x.test(text));
    if (r) return mk(r.subject, r.element, r.mechanism, r.rule, on);
  }
  const base = slug(f.signature || f.title);
  return { key: `${f.cause}|unclassified|${base}`, cause: f.cause, subject: "unclassified", element: base, mechanism: "unclassified", basis: "fallback" };
}

export function causeKeysOfFindings(findings: Pick<Finding, "cause_key">[]): string[] {
  return [...new Set(findings.map((f) => f.cause_key?.key).filter((x): x is string => !!x))];
}
