// World / Scenario の定義（仕様 02 章）。Rules 層・Preconditions 層は置かない。
// 硬い制約は実行環境と対象アプリの現実に置き、業務上の決まりは世界の中の情報（共有フォルダーの手順書・お知らせメール・Actor の初期知識）に置く。
// サービスの種類とイベントの種類は、ここでは kind という名前だけを持つ。中身の検証は、登録された種類ごとの定義（parts.ts）に渡す。
import { z } from "zod";
import { PACE_KEYS } from "./pace.ts";

const id = z.string().regex(/^[a-z][a-z0-9_-]*$/, "id は小文字英数・_・- のみ（先頭は英字）");
const proficiency = z.enum(["low", "mid", "high"]);
const rate = z.number().positive();
/** 人の速さの上書き（単位と既定は pace.ts の表）。慣れで変えるなら 3 つ書く。 */
const PaceSchema = z.partialRecord(z.enum(PACE_KEYS), z.union([rate, z.strictObject({ low: rate, mid: rate, high: rate })]));

// ---------- World ----------
/** 世界に立てるサービス。kind 以外の項目は、その種類の定義（parts.ts の ServiceKind）が決める。 */
export const ServiceSchema = z.looseObject({ kind: z.string().min(1) });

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
  /** この人だけの速さ。World の pace より先に見る。 */
  pace: PaceSchema.optional(),
  /**
   * active: 自分から動く（既定）。
   * reactive: メールや声かけが届くまでは何もしない（考えない）。届いたら起きて、対応が済んだら finish で寝る。
   * 依頼の出し手や承認する人のように、返事をするだけの人に使う。
   */
  app_check_minutes: z.number().int().positive().optional(),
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
  /** この世界の人の速さ（別の国・別の職場）。 */
  pace: PaceSchema.optional(),
  work_time: z.array(z.strictObject({
    name: z.string().min(1),
    when: z.lazy(() => ConditionSchema),
    people: z.array(id).optional(),
    minutes: z.number().int().positive(),
  })).optional(),
  topology: z.object({
    locations: z.array(LocationSchema).min(1),
    /** 声が届く Location の組（同じ Location の中は常に届く）。 */
    access: z.array(z.object({ from: id, to: id, kind: z.literal("voice").default("voice") })).default([]),
  }),
});

// ---------- Scenario ----------
const clock = z.string().regex(/^\d{1,2}:\d{2}$/, "時刻は HH:MM");

const isCalendarDate = (s: string) => {
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().startsWith(s);
};
const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日付は YYYY-MM-DD").refine(isCalendarDate, "暦にない日付です");

export const worldTime = (date: string, ms: number): number => Date.parse(`${date}T00:00:00+09:00`) + ms;

/** Scenario が date を省いたときの日付。月曜で、その週と翌週の月曜はどちらも日本の祝日でない（「来週月曜」で祝日の話が混ざらない）。 */
export const DEFAULT_DATE = "2026-10-19";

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
  /** 呼ぶ側が足した手で起きた事実（app_event）。data は書いた項目が全部一致するもの、min は起きた回数。 */
  | { app_event: { name: string; actor?: string; data?: Record<string, string | number | boolean>; min?: number } }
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
    z.object({
      app_event: z.strictObject({
        name: z.string().min(1),
        actor: id.optional(),
        data: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
        min: z.number().int().min(1).optional(),
      }),
    }),
    z.object({ all: z.array(ConditionSchema).min(1) }),
    z.object({ any: z.array(ConditionSchema).min(1) }),
  ]),
);

/** 世界に起こす出来事。kind 以外の項目は、その種類の定義（parts.ts の EventKind）が決める。 */
export const EventActionSchema = z.looseObject({ kind: z.string().min(1) });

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
  /** 仮想時計が始まる日（YYYY-MM-DD）。省くと DEFAULT_DATE。分岐では分岐元の日付を使う。 */
  date: calendarDate.optional(),
  /** 仮想時計の開始時刻。 */
  start: clock,
  events: z.array(EventSchema).default([]),
  /**
   * 目的の達成を見る名前つきの条件。stop.when（終わりまで進んだか）とは別の数字になる。
   * 名前ごとに、達した Trial の割合が出る。
   */
  goals: z.array(z.strictObject({ name: z.string().min(1), when: ConditionSchema })).default([]),
  stop: z.object({ at: clock, when: ConditionSchema.optional() }),
  limits: LimitsSchema,
});

export type Service = z.infer<typeof ServiceSchema>;
export type Workstation = z.infer<typeof WorkstationSchema>;
export type Actor = z.infer<typeof ActorSchema>;
export type World = z.infer<typeof WorldSchema>;
export type Scenario = z.infer<typeof ScenarioSchema>;
export type ScenarioEvent = z.infer<typeof EventSchema>;
export type Goal = Scenario["goals"][number];
export type EventAction = z.infer<typeof EventActionSchema>;
export type Limits = z.infer<typeof LimitsSchema>;

export function parseClock(s: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) throw new Error(`時刻の形が正しくありません: ${s}`);
  return (Number(m[1]) * 60 + Number(m[2])) * 60_000;
}

/** 氏名の表示順が違うアプリでも、部分一致で別人を選ばない。 */
export const personNames = (name: string) => [name, name.split(/\s+/).reverse().join(" ")];

export function formatClock(ms: number): string {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600) % 24;
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(h)}:${p(m)}:${p(s)}`;
}

/** 仮想時計の ms（開始日の 0:00 起点）が指す日。端末のタイムゾーンに依らないよう、UTC の暦で数える。 */
const dayOf = (date: string, ms: number) => new Date(Date.parse(`${date}T00:00:00Z`) + Math.floor(ms / 86_400_000) * 86_400_000);

/** 月曜始まりの卓上暦。月をまたぐ所でも日付と曜日を対にする。 */
export function calendar(date = DEFAULT_DATE, ms = 0): string {
  const offset = (dayOf(date, ms).getUTCDay() + 6) % 7;
  return ["今週", "来週"].map((label, week) => {
    const days = Array.from("月火水木金土日", (weekday, i) => {
      const d = dayOf(date, ms + (week * 7 + i - offset) * 86_400_000);
      return `${d.getUTCMonth() + 1}/${d.getUTCDate()}${weekday}`;
    });
    return label + " " + days.join(" ");
  }).join("\n");
}

/** 日付の曜日（「月」など）。 */
export function weekdayOf(date: string, ms = 0): string {
  return "日月火水木金土"[dayOf(date, ms).getUTCDay()];
}

/** 次の平日の日付（金曜・土曜の次は月曜）。 */
export function nextWeekday(date: string, ms = 0): string {
  let d = dayOf(date, ms);
  do d = new Date(d.getTime() + 86_400_000);
  while ([0, 6].includes(d.getUTCDay()));
  return d.toISOString().slice(0, 10);
}

/** 「10 月 19 日（月）」 */
export function formatDate(date: string, ms = 0): string {
  const d = dayOf(date, ms);
  return `${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日（${weekdayOf(date, ms)}）`;
}

/** 「2026 年 10 月 19 日（月）」 */
export function formatLongDate(date: string, ms = 0): string {
  return `${dayOf(date, ms).getUTCFullYear()} 年 ${formatDate(date, ms)}`;
}

/** 人に見える時刻。「10 月 19 日（月）09:12」 */
export function formatDateClock(date: string, ms: number): string {
  return `${formatDate(date, ms)}${formatClock(ms).slice(0, 5)}`;
}
