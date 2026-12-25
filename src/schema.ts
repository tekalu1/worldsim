// World / Scenario の定義（仕様 02 章）。Rules 層・Preconditions 層は置かない。
// 硬い制約は Docker/OS/アプリの現実に置き、業務上の決まりは世界の中の情報（共有フォルダーの手順書・お知らせメール・Actor の初期知識）に置く。
import { z } from "zod";
import { AiStandInSchema } from "./standin.ts";

const id = z.string().regex(/^[a-z][a-z0-9_-]*$/, "id は小文字英数・_・- のみ（先頭は英字）");
const proficiency = z.enum(["low", "mid", "high"]);

// ---------- World ----------
export const ServiceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("pleiad"),
    /** 対象アプリのリポジトリ（git archive の元）。 */
    repo: z.string(),
    /** 版を固定する git の ref。省略は HEAD。 */
    ref: z.string().default("HEAD"),
    port: z.number().int().default(7420),
    env: z.record(z.string(), z.string()).default({}),
    /** AI バックエンドの代役（.cache の写しにだけ当てる差し替え。src/standin.ts）。省くと fake のまま。 */
    ai_stand_in: AiStandInSchema.optional(),
  }),
  z.object({ kind: z.literal("mailpit") }),
  z.object({
    kind: z.literal("web_app"),
    /** 小さな対象 Web アプリの置き場（World YAML からの相対パス可）。server.js を workstation イメージの node で動かす。 */
    path: z.string(),
    port: z.number().int().default(8080),
  }),
  z.object({
    kind: z.literal("shared_folder"),
    /** 初期ファイル。source は World YAML からの相対パス。 */
    files: z
      .array(
        z
          .object({ path: z.string(), source: z.string().optional(), content: z.string().optional(), content_base64: z.string().optional() })
          .refine((f) => [f.source, f.content, f.content_base64].filter((x) => x !== undefined).length === 1, "source・content・content_base64 のどれか 1 つ"),
      )
      .default([]),
  }),
]);

export const WorkstationAppSchema = z.enum(["chromium", "libreoffice", "mail-cli"]);

export const WorkstationSchema = z.object({
  /** browser はブラウザーだけの軽い型、desktop は Xvfb + LibreOffice を持つ型。 */
  kind: z.enum(["browser", "desktop"]).default("browser"),
  /** この端末に入っている道具。省略時は browser=chromium+mail-cli、desktop=chromium+libreoffice+mail-cli。 */
  apps: z.array(WorkstationAppSchema).min(1).optional(),
  /** 置かれている Location。 */
  location: id,
  /** この端末の持ち主のメールアドレス。 */
  mail: z.string().email(),
});

/** Workstation が持つ道具の一覧（省略時の既定をここで決める）。 */
export function workstationApps(w: Pick<Workstation, "kind" | "apps">): z.infer<typeof WorkstationAppSchema>[] {
  return w.apps ?? (w.kind === "desktop" ? ["chromium", "libreoffice", "mail-cli"] : ["chromium", "mail-cli"]);
}

export const ActorSchema = z.object({
  id,
  name: z.string(),
  role: z.string(),
  goal: z.string(),
  constraints: z.array(z.string()).default([]),
  tool_proficiency: z.object({ browser: proficiency, files: proficiency, mail: proficiency }),
  initial_knowledge: z.array(z.string()).default([]),
  workstation: id,
  /**
   * active: 自分から動く（既定）。
   * reactive: メールや声かけが届くまでは何もしない（考えない）。届いたら起きて、対応が済んだら finish で寝る。
   * 依頼の出し手や承認する人のように、返事をするだけの人に使う。
   */
  behavior: z.enum(["active", "reactive"]).default("active"),
});

export const LocationSchema = z.object({ id, name: z.string(), description: z.string().optional() });

export const WorldSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  infrastructure: z.object({
    services: z.record(id, ServiceSchema),
    workstations: z.record(id, WorkstationSchema),
  }),
  actors: z.array(ActorSchema).min(1),
  topology: z.object({
    locations: z.array(LocationSchema).min(1),
    /** 声が届く Location の組（同じ Location の中は常に届く）。 */
    access: z.array(z.object({ from: id, to: id, kind: z.literal("voice").default("voice") })).default([]),
  }),
});

// ---------- Scenario ----------
const clock = z.string().regex(/^\d{1,2}:\d{2}$/, "時刻は HH:MM");

/**
 * メールの条件。from / to は完全一致（大文字小文字は無視）、subject は部分一致。
 * body_contains: 本文に全部の語が入っている。
 * body_mentions_file: 本文が dir の中のファイルの名前（拡張子つき・なし）に触れている。new_only なら、Run の途中で作られたファイルだけ。
 */
export interface MailPattern {
  from?: string;
  to?: string;
  subject?: string;
  body_contains?: string[];
  body_mentions_file?: { dir: string; new_only?: boolean };
}

/**
 * 伝達の条件。伝達 = 世界の中で実際に起きた「X から Y へ、〜という中身を伝えた」こと。手段（via）はメールか、その場の発言（say）。
 * from / to は人のメールアドレス（発言は、話した人・声が届いた人の Workstation のアドレスに読み替える）。
 * to はメールなら宛先と cc、発言なら声が届いた人（facts の heard_by）のどれか。subject はメールにしか無い（発言には合わない）。
 * via を省くと、メールでも発言でもよい。
 * after: この伝達が、after に合う伝達より後に起きたこと。after の中にも after を書ける（依頼 → 返事 → 報告のような順番）。
 */
export interface MessagePattern extends MailPattern {
  via?: "mail" | "say";
  after?: MessagePattern;
}

export type Condition =
  | { message_exists: MessagePattern }
  /** メールだけの伝達（message_exists の via: mail と同じ。after もメール）。after: このメールが、after に合うメールより後に送られたものであること。 */
  | { mail_exists: MailPattern & { after?: MailPattern } }
  | { new_files: { dir: string; min: number } }
  | { all: Condition[] }
  | { any: Condition[] };

const MailPatternSchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  subject: z.string().optional(),
  body_contains: z.array(z.string().min(1)).min(1).optional(),
  body_mentions_file: z.object({ dir: z.string(), new_only: z.boolean().optional() }).optional(),
});

const MessagePatternSchema: z.ZodType<MessagePattern> = z.lazy(() =>
  MailPatternSchema.extend({ via: z.enum(["mail", "say"]).optional(), after: MessagePatternSchema.optional() }).strict(),
);

export const ConditionSchema: z.ZodType<Condition> = z.lazy(() =>
  z.union([
    z.object({ message_exists: MessagePatternSchema }),
    z.object({
      mail_exists: MailPatternSchema.extend({ after: MailPatternSchema.optional() }),
    }),
    z.object({ new_files: z.object({ dir: z.string(), min: z.number().int().min(1).default(1) }) }),
    z.object({ all: z.array(ConditionSchema).min(1) }),
    z.object({ any: z.array(ConditionSchema).min(1) }),
  ]),
);

export const EventActionSchema = z.discriminatedUnion("kind", [
  /** メールを世界に差し込む。本文では {{service.<id>.url}} を使える。 */
  z.object({
    kind: z.literal("mail"),
    from: z.string(),
    from_name: z.string().optional(),
    to: z.array(z.string()).min(1),
    subject: z.string(),
    body: z.string(),
  }),
  /** ファイルを共有フォルダー（または端末）に置く。 */
  z.object({
    kind: z.literal("file"),
    workstation: id,
    path: z.string(),
    content: z.string(),
  }),
  /**
   * 管理者が前もって済ませた Pleiad の設定を、世界の状態として置く（Deploy / Config）。
   * Actor には何も告げない（画面とアプリの状態が変わるだけ）。
   */
  z.object({
    kind: z.literal("pleiad_config"),
    service: id,
    /** AI のログインを済ませておく。 */
    login: z.boolean().default(false),
    /** 作業フォルダーを作り、そこで会話を 1 つ始めておく。 */
    work_folder: z.string().optional(),
    /** その会話で最初に送っておく一言（管理者の動作確認）。 */
    first_message: z.string().optional(),
  }),
]);

export const EventSchema = z
  .object({
    id,
    type: z.enum(["deploy", "external", "state_change"]),
    at: clock.optional(),
    when: ConditionSchema.optional(),
    action: EventActionSchema,
  })
  .refine((e) => e.at !== undefined || e.when !== undefined, "at か when のどちらかが要る");

export const LimitsSchema = z
  .object({
    max_llm_calls: z.number().int().default(150),
    max_wall_minutes: z.number().default(45),
    max_steps_per_actor: z.number().int().default(80),
    max_cost_usd: z.number().default(3),
  })
  .default({ max_llm_calls: 150, max_wall_minutes: 45, max_steps_per_actor: 80, max_cost_usd: 3 });

export const ScenarioSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  /** 仮想時計の開始時刻。 */
  start: clock,
  events: z.array(EventSchema).default([]),
  stop: z.object({ at: clock, when: ConditionSchema.optional() }),
  limits: LimitsSchema,
});

export type Service = z.infer<typeof ServiceSchema>;
export type Workstation = z.infer<typeof WorkstationSchema>;
export type Actor = z.infer<typeof ActorSchema>;
export type World = z.infer<typeof WorldSchema>;
export type Scenario = z.infer<typeof ScenarioSchema>;
export type ScenarioEvent = z.infer<typeof EventSchema>;
export type EventAction = z.infer<typeof EventActionSchema>;
export type Limits = z.infer<typeof LimitsSchema>;

export function parseClock(s: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) throw new Error(`時刻の形が正しくありません: ${s}`);
  return (Number(m[1]) * 60 + Number(m[2])) * 60_000;
}

export function formatClock(ms: number): string {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600) % 24;
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(h)}:${p(m)}:${p(s)}`;
}
