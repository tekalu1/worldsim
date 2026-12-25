// 世界の部品（サービスの種類・イベントの種類）の登録。
// 中核は種類の名前を知らない。World / Scenario の検証は、ここに登録された定義に渡すだけにする。
// 中核が持つのは、どの環境にもある出来事（メール・ファイル）と、変化の種類（changes.ts）だけ。
import { z } from "zod";
import type { CauseHints } from "./cause-key.ts";
import { CHANGE_EVENT_KINDS } from "./changes.ts";
import type { World } from "./schema.ts";

export interface ServiceKind<S extends { kind: string } = any> {
  kind: string;
  /** kind を含むサービス全体の検証（既定値もここで付ける）。 */
  schema: z.ZodType<S>;
  /** 評価役に渡す「対象のアプリ」の説明の 1 行。アプリでないサービスは持たない。 */
  describe?(id: string, service: S): string;
  /** 対象ではなく職場の道具なら、その呼び名（評価役に渡す）。 */
  tool?: string;
  /** このアプリに固有の、摩擦の原因の鍵を付ける規則。 */
  causeHints?: CauseHints;
  /** このアプリの自動テストを書くときの注意（テストを書く側に渡す）。 */
  testNotes?: string[];
}

export interface EventCheckContext {
  world: World;
  eventId: string;
}

export interface EventKind<A extends { kind: string } = any> {
  kind: string;
  /** kind を含む action 全体の検証。 */
  schema: z.ZodType<A>;
  /** World と照らした検査。誤りの文を返す。 */
  check?(action: A, ctx: EventCheckContext): string[];
  /** {{service.<id>.url}} を書ける文字列。 */
  templates?(action: A): string[];
  /** この出来事の差出人になる、World の外のアドレス（条件に書けるようになる）。 */
  senders?(action: A): string[];
  /** この出来事を起こした後のアプリの状態の説明（自動テストの前提として書く）。 */
  stateText?(action: A): string[];
}

export class WorldParts {
  readonly services = new Map<string, ServiceKind>();
  /** 記録の分析だけに使う旧形式の説明。新しい世界の検証では受け付けない。 */
  readonly recordedDescriptions = new Map<string, (name: string) => string>();
  readonly events = new Map<string, EventKind>();

  service<S extends { kind: string }>(def: ServiceKind<S>): this {
    if (this.services.has(def.kind)) throw new Error(`サービスの種類 ${def.kind} は登録済み`);
    this.services.set(def.kind, def);
    return this;
  }

  event<A extends { kind: string }>(def: EventKind<A>): this {
    if (this.events.has(def.kind)) throw new Error(`イベントの種類 ${def.kind} は登録済み`);
    this.events.set(def.kind, def);
    return this;
  }

  /** 世界にある種類の causeHints をまとめる。世界が分からない記録には、登録した全部の規則を当てる。 */
  causeHints(world: World | null): CauseHints[] {
    const kinds = world ? Object.values(world.infrastructure.services).map((s) => s.kind) : [...this.services.keys()];
    return kinds.flatMap((kind) => {
      const h = this.services.get(kind)?.causeHints;
      return h ? [h] : [];
    });
  }
}

const workstationExists = (ctx: EventCheckContext, id: string): string[] =>
  ctx.world.infrastructure.workstations[id] ? [] : [`event ${ctx.eventId}: 未定義の workstation ${id}`];

/** メール 1 通を世界に差し込む。本文では {{service.<id>.url}} を使える。 */
export const MailActionSchema = z.object({
  kind: z.literal("mail"),
  from: z.string(),
  from_name: z.string().optional(),
  to: z.array(z.string()).min(1),
  subject: z.string(),
  body: z.string(),
});
export type MailAction = z.infer<typeof MailActionSchema>;

/** ファイルを共有フォルダー（または端末）に置く。 */
export const FileActionSchema = z.object({
  kind: z.literal("file"),
  workstation: z.string(),
  path: z.string(),
  content: z.string(),
});
export type FileAction = z.infer<typeof FileActionSchema>;

const BUILT_IN: EventKind[] = [
  {
    kind: "mail",
    schema: MailActionSchema,
    check(a: MailAction, ctx) {
      const addresses = new Set(Object.values(ctx.world.infrastructure.workstations).map((w) => w.mail));
      return a.to.filter((t) => !addresses.has(t)).map((t) => `event ${ctx.eventId}: 宛先 ${t} は World の誰のアドレスでもない`);
    },
    templates: (a: MailAction) => [a.body],
    senders: (a: MailAction) => [a.from],
  },
  { kind: "file", schema: FileActionSchema, check: (a: FileAction, ctx) => workstationExists(ctx, a.workstation) },
];

/** 中核のイベントだけを登録した入れ物。サービスの種類と、アプリ固有のイベントは呼ぶ側が足す。 */
export function createParts(): WorldParts {
  const parts = new WorldParts();
  for (const def of [...BUILT_IN, ...CHANGE_EVENT_KINDS]) parts.event(def);
  return parts;
}
