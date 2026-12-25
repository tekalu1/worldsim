// World / Scenario の検証。ファイルは読まない（読むのは中核の外の load.ts）。
import type { WorldParts } from "./parts.ts";
import { ScenarioSchema, WorldSchema, type Condition, type MessagePattern, type Scenario, type World } from "./schema.ts";

export class ValidationError extends Error {}

type Issue = { path: PropertyKey[]; message: string };
const fmt = (file: string, lines: string[]) => new ValidationError(`${file} が正しくありません:\n` + lines.map((e) => `  - ${e}`).join("\n"));
const issueLines = (issues: Issue[], prefix = "") => issues.map((i) => `${[prefix, ...i.path.map(String)].filter(Boolean).join(".") || "(root)"}: ${i.message}`);

export function parseWorld(raw: unknown, parts: WorldParts, file = "world"): World {
  const r = WorldSchema.safeParse(raw);
  if (!r.success) throw fmt(file, issueLines(r.error.issues));
  const w = r.data;
  const errs: string[] = [];
  for (const [id, svc] of Object.entries(w.infrastructure.services)) {
    const def = parts.services.get(svc.kind);
    if (!def) {
      errs.push(`service ${id}: 知らない種類 ${svc.kind}（使える種類: ${[...parts.services.keys()].join(", ") || "なし"}）`);
      continue;
    }
    const s = def.schema.safeParse(svc);
    if (!s.success) errs.push(...issueLines(s.error.issues, `infrastructure.services.${id}`));
    else w.infrastructure.services[id] = s.data;
  }
  const locs = new Set(w.topology.locations.map((l) => l.id));
  for (const [id, ws] of Object.entries(w.infrastructure.workstations)) {
    if (!locs.has(ws.location)) errs.push(`workstation ${id}: 未定義の location ${ws.location}`);
  }
  const actorIds = new Set<string>();
  const wsUsed = new Set<string>();
  for (const a of w.actors) {
    if (actorIds.has(a.id)) errs.push(`actor ${a.id}: id が重複`);
    actorIds.add(a.id);
    if (!w.infrastructure.workstations[a.workstation]) errs.push(`actor ${a.id}: 未定義の workstation ${a.workstation}`);
    if (wsUsed.has(a.workstation)) errs.push(`actor ${a.id}: workstation ${a.workstation} を別の Actor も使っている`);
    wsUsed.add(a.workstation);
  }
  for (const rule of w.work_time ?? []) {
    for (const person of rule.people ?? []) {
      if (!actorIds.has(person)) errs.push(`work_time ${rule.name}: 未定義の actor ${person}`);
    }
  }
  for (const acc of w.topology.access) {
    if (!locs.has(acc.from) || !locs.has(acc.to)) errs.push(`access ${acc.from}->${acc.to}: 未定義の location`);
  }
  if (errs.length) throw fmt(file, errs);
  return w;
}

export function parseScenario(raw: unknown, world: World, parts: WorldParts, file = "scenario"): Scenario {
  const r = ScenarioSchema.safeParse(raw);
  if (!r.success) throw fmt(file, issueLines(r.error.issues));
  const s = r.data;
  const errs: string[] = [];
  const ids = new Set<string>();
  const addresses = new Set(Object.values(world.infrastructure.workstations).map((w) => w.mail));
  // 条件に書いたメールアドレスは、World の誰かのもの（または外部の送り手として events に出てくるもの）であること（綴りの誤りで永久に満たされない条件を防ぐ）
  const known = new Set(addresses);
  for (const e of s.events) {
    if (ids.has(e.id)) errs.push(`event ${e.id}: id が重複`);
    ids.add(e.id);
    const def = parts.events.get(e.action.kind);
    if (!def) {
      errs.push(`event ${e.id}: 知らない種類 ${e.action.kind}（使える種類: ${[...parts.events.keys()].join(", ")}）`);
      continue;
    }
    const a = def.schema.safeParse(e.action);
    if (!a.success) {
      errs.push(...issueLines(a.error.issues, `event ${e.id}`));
      continue;
    }
    e.action = a.data;
    errs.push(...(def.check?.(a.data, { world, eventId: e.id }) ?? []));
    for (const text of def.templates?.(a.data) ?? []) {
      for (const m of text.matchAll(/\{\{service\.([a-z0-9_-]+)\.url\}\}/g)) {
        if (!world.infrastructure.services[m[1]]) errs.push(`event ${e.id}: 未定義の service ${m[1]}`);
      }
    }
    for (const from of def.senders?.(a.data) ?? []) known.add(from);
  }
  const checkCond = (c: Condition, where: string): void => {
    if ("all" in c) c.all.forEach((x) => checkCond(x, where));
    else if ("any" in c) c.any.forEach((x) => checkCond(x, where));
    else if ("app_event" in c) {
      const { actor } = c.app_event;
      if (actor !== undefined && !world.actors.some((a) => a.id === actor)) errs.push(`${where}: app_event の actor ${actor} は World の誰でもない`);
    } else if ("mail_exists" in c) {
      const { after, ...p } = c.mail_exists;
      for (const pat of [p, after]) {
        for (const a of [pat?.from, pat?.to]) if (a !== undefined && !known.has(a)) errs.push(`${where}: メールの条件のアドレス ${a} は World にも events にも出てこない`);
      }
    } else if ("message_exists" in c) {
      for (let p: MessagePattern | undefined = c.message_exists; p; p = p.after) {
        for (const a of [p.from, p.to]) {
          if (a === undefined) continue;
          if (!known.has(a)) errs.push(`${where}: 伝達の条件のアドレス ${a} は World にも events にも出てこない`);
          // 発言は World の中の人どうしにしか起きない（外の送り手は話さない）
          else if (p.via === "say" && !addresses.has(a)) errs.push(`${where}: 発言の条件のアドレス ${a} は World の誰のものでもない（発言は World の中の人どうしにしか起きない）`);
        }
        if (p.via === "say" && p.subject !== undefined) errs.push(`${where}: 発言には件名が無いので subject は書けない`);
      }
    }
  };
  if (s.stop.when) checkCond(s.stop.when, "stop.when");
  for (const rule of world.work_time ?? []) checkCond(rule.when, `work_time ${rule.name} の when`);
  for (const e of s.events) if (e.when) checkCond(e.when, `event ${e.id} の when`);
  const goalNames = new Set<string>();
  for (const g of s.goals) {
    if (goalNames.has(g.name)) errs.push(`goal ${g.name}: 名前が重複`);
    goalNames.add(g.name);
    checkCond(g.when, `goal ${g.name} の when`);
  }
  if (errs.length) throw fmt(file, errs);
  return s;
}
