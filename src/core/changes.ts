// 世界の途中で起きる変化。形と World に照らした検査と、中核で起こすもの（CORE_CHANGE_KINDS）を持つ。
// 欠勤・復帰・依頼の集中・決まりの変更は、どの実行環境にもある口（メールを届ける・ファイルを書く）だけで起こせるので、中核が起こす。
// ほかは実行環境が起こす（environment.ts の fire）。起こせない種類を使う Scenario は、Run を始める前に誤りになる。
import { z } from "zod";
import type { ActorRuntime } from "./actor.ts";
import { AUTO_REPLY_SUBJECT } from "./conditions.ts";
import type { Engine } from "./engine.ts";
import type { Environment, OutgoingMail } from "./environment.ts";
import type { EventCheckContext, EventKind } from "./parts.ts";
import type { RunLog } from "./records.ts";

const actorExists = (ctx: EventCheckContext, id: string): string[] =>
  ctx.world.actors.some((a) => a.id === id) ? [] : [`event ${ctx.eventId}: 未定義の actor ${id}`];
const serviceExists = (ctx: EventCheckContext, id: string): string[] =>
  ctx.world.infrastructure.services[id] ? [] : [`event ${ctx.eventId}: 未定義の service ${id}`];
const addressesExist = (ctx: EventCheckContext, list: string[]): string[] => {
  const known = new Set(Object.values(ctx.world.infrastructure.workstations).map((w) => w.mail));
  return list.filter((a) => !known.has(a)).map((a) => `event ${ctx.eventId}: 宛先 ${a} は World の誰のアドレスでもない`);
};

/** アプリの版の入れ替え。 */
export const AppVersionSchema = z.strictObject({ kind: z.literal("app_version"), service: z.string(), ref: z.string().min(1) });

/** 人の権限の変更。権限の名前は、対象のアプリや実行環境が解く。 */
export const PermissionChangeSchema = z
  .strictObject({
    kind: z.literal("permission_change"),
    actor: z.string(),
    service: z.string().optional(),
    grant: z.array(z.string().min(1)).default([]),
    revoke: z.array(z.string().min(1)).default([]),
  })
  .refine((a) => a.grant.length + a.revoke.length > 0, "grant か revoke のどちらかが要る");

/** 人の欠勤。欠勤の間は動かず、届いたものは読まれない。 */
export const AbsenceSchema = z.strictObject({
  kind: z.literal("absence"),
  actor: z.string(),
  /** 不在を知らせる自動返信の本文。省くと何も返さない。 */
  auto_reply: z.string().optional(),
});

/** 欠勤していた人の復帰。 */
export const ReturnSchema = z.strictObject({ kind: z.literal("return"), actor: z.string() });

/** 依頼の集中。同じ時刻に、何件もの依頼がメールで届く。 */
export const RequestBurstSchema = z.strictObject({
  kind: z.literal("request_burst"),
  from: z.string(),
  from_name: z.string().optional(),
  to: z.array(z.string()).min(1),
  requests: z.array(z.strictObject({ subject: z.string(), body: z.string() })).min(1),
});

/** 決まりの変更。お知らせのメールと、手順書などのファイルの差し替え（どちらか、または両方）。 */
export const RuleChangeSchema = z
  .strictObject({
    kind: z.literal("rule_change"),
    notice: z.strictObject({ from: z.string(), from_name: z.string().optional(), to: z.array(z.string()).min(1), subject: z.string(), body: z.string() }).optional(),
    files: z.array(z.strictObject({ workstation: z.string(), path: z.string(), content: z.string() })).default([]),
  })
  .refine((a) => a.notice !== undefined || a.files.length > 0, "notice か files のどちらかが要る");

export const CHANGE_EVENT_KINDS: EventKind[] = [
  { kind: "app_version", schema: AppVersionSchema, check: (a: z.infer<typeof AppVersionSchema>, ctx) => serviceExists(ctx, a.service) },
  {
    kind: "permission_change",
    schema: PermissionChangeSchema,
    check: (a: z.infer<typeof PermissionChangeSchema>, ctx) => [...actorExists(ctx, a.actor), ...(a.service ? serviceExists(ctx, a.service) : [])],
  },
  { kind: "absence", schema: AbsenceSchema, check: (a: z.infer<typeof AbsenceSchema>, ctx) => actorExists(ctx, a.actor) },
  { kind: "return", schema: ReturnSchema, check: (a: z.infer<typeof ReturnSchema>, ctx) => actorExists(ctx, a.actor) },
  {
    kind: "request_burst",
    schema: RequestBurstSchema,
    check: (a: z.infer<typeof RequestBurstSchema>, ctx) => addressesExist(ctx, a.to),
    templates: (a: z.infer<typeof RequestBurstSchema>) => a.requests.map((r) => r.body),
    senders: (a: z.infer<typeof RequestBurstSchema>) => [a.from],
  },
  {
    kind: "rule_change",
    schema: RuleChangeSchema,
    check: (a: z.infer<typeof RuleChangeSchema>, ctx) => [
      ...(a.notice ? addressesExist(ctx, a.notice.to) : []),
      ...a.files.filter((f) => !ctx.world.infrastructure.workstations[f.workstation]).map((f) => `event ${ctx.eventId}: 未定義の workstation ${f.workstation}`),
    ],
    templates: (a: z.infer<typeof RuleChangeSchema>) => (a.notice ? [a.notice.body] : []),
    senders: (a: z.infer<typeof RuleChangeSchema>) => (a.notice ? [a.notice.from] : []),
  },
];

// ---------- 中核で起こすもの ----------

/** 中核が起こす種類（実行環境の eventKinds に無くてよい）。 */
export const CORE_CHANGE_KINDS: ReadonlySet<string> = new Set(["absence", "return", "request_burst", "rule_change"]);

/** 欠勤と復帰が世界に触る口。 */
export interface AbsenceIo {
  env: Pick<Environment, "mails" | "deliverMail">;
  engine: Pick<Engine, "suspend" | "resume">;
  log: RunLog;
  actors: ActorRuntime[];
  person(actorId: string): { name: string; address: string };
  /** まだ読んでいない声かけがある。 */
  hasHeard(actorId: string): boolean;
  /** 届けたメールを事実に残し、宛先の人を起こす。 */
  delivered(now: number, by: string, mail: OutgoingMail, result: { ok: boolean; id?: string }): void;
}

export type ChangeResult = { ok: boolean; error?: string };

/** 欠勤を始める。手の途中なら、その手が終わる時刻からいなくなる。 */
export async function startAbsence(io: AbsenceIo, eventId: string, action: z.infer<typeof AbsenceSchema>, now: number): Promise<ChangeResult> {
  const rt = io.actors.find((a) => a.id === action.actor)!;
  if (rt.absence) return { ok: false, error: `${action.actor} はすでに欠勤しています` };
  const seen = (await io.env.mails()).map((m) => m.id);
  const { until, idle } = io.engine.suspend(rt.id);
  rt.absence = { since: until, auto_reply: action.auto_reply, was_idle: idle, seen, held: [], replied: [] };
  io.log.fact(now, "actor_absent", { actor: rt.id, event_id: eventId, ...(until > now ? { finishing_ms: until - now } : {}) });
  return { ok: true };
}

/** 復帰する。欠勤の間に溜まったものがあるか、欠勤の前にやりかけていれば、動き出す。 */
export async function endAbsence(io: AbsenceIo, eventId: string, action: z.infer<typeof ReturnSchema>, now: number): Promise<ChangeResult> {
  const rt = io.actors.find((a) => a.id === action.actor)!;
  if (!rt.absence) return { ok: false, error: `${action.actor} は欠勤していません` };
  await holdMails(io, now);
  const a = rt.absence;
  rt.absence = null;
  const work = !a.was_idle || a.held.length > 0 || io.hasHeard(rt.id);
  io.engine.resume(rt.id, work ? a.since : undefined);
  io.log.fact(now, "actor_returned", { actor: rt.id, event_id: eventId, absent_ms: Math.max(0, now - a.since), waiting_mails: [...a.held] });
  return { ok: true };
}

/**
 * 欠勤中の人に届いたメールを数え、自動返信を返す。出所（出来事・ほかの人・アプリの通知）を問わないように、メールの一覧の差で見る。
 * 自動返信は差出人 1 人につき 1 回。自動返信には返さない。
 */
export async function holdMails(io: AbsenceIo, now: number): Promise<void> {
  const away = io.actors.filter((a) => a.absence);
  if (!away.length) return;
  for (let again = true; again; ) {
    again = false;
    const mails = await io.env.mails();
    for (const rt of away) {
      const a = rt.absence!;
      const { name, address } = io.person(rt.id);
      const me = address.toLowerCase();
      const seen = new Set(a.seen);
      for (const m of mails) {
        if (seen.has(m.id)) continue;
        a.seen.push(m.id);
        if (m.from.toLowerCase() === me || ![...(m.to ?? []), ...(m.cc ?? [])].some((t) => t.toLowerCase() === me)) continue;
        a.held.push(m.id);
        io.log.fact(now, "mail_held", { actor: rt.id, mail_id: m.id, from: m.from, subject: m.subject });
        if (a.auto_reply === undefined || a.replied.includes(m.from) || m.subject.startsWith(AUTO_REPLY_SUBJECT)) continue;
        a.replied.push(m.from);
        const mail = { from: address, from_name: name, to: [m.from], subject: `${AUTO_REPLY_SUBJECT}${m.subject}`, body: a.auto_reply };
        io.delivered(now, `auto_reply:${rt.id}`, mail, await io.env.deliverMail(mail));
        again = true; // 返した先も欠勤中なら、届いた自動返信を数える
      }
    }
  }
}
