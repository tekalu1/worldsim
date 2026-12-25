import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { ScenarioSchema, WorldSchema, type Condition, type MessagePattern, type Scenario, type World } from "./schema.ts";

export class ValidationError extends Error {}

function readYaml(file: string): unknown {
  try {
    return parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new ValidationError(`${file} を読めません: ${(e as Error).message}`);
  }
}

function fmtIssues(file: string, issues: { path: PropertyKey[]; message: string }[]): string {
  return `${file} が正しくありません:\n` + issues.map((i) => `  - ${i.path.map(String).join(".") || "(root)"}: ${i.message}`).join("\n");
}

export function parseWorld(raw: unknown, file = "world"): World {
  const r = WorldSchema.safeParse(raw);
  if (!r.success) throw new ValidationError(fmtIssues(file, r.error.issues));
  const w = r.data;
  const errs: string[] = [];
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
  for (const acc of w.topology.access) {
    if (!locs.has(acc.from) || !locs.has(acc.to)) errs.push(`access ${acc.from}->${acc.to}: 未定義の location`);
  }
  const svcKinds = Object.values(w.infrastructure.services).map((s) => s.kind);
  for (const need of ["pleiad", "mailpit", "shared_folder"] as const) {
    if (!svcKinds.includes(need)) errs.push(`services に ${need} が要る（Phase 0）`);
  }
  if (errs.length) throw new ValidationError(`${file} が正しくありません:\n` + errs.map((e) => `  - ${e}`).join("\n"));
  return w;
}

export function parseScenario(raw: unknown, world: World, file = "scenario"): Scenario {
  const r = ScenarioSchema.safeParse(raw);
  if (!r.success) throw new ValidationError(fmtIssues(file, r.error.issues));
  const s = r.data;
  const errs: string[] = [];
  const ids = new Set<string>();
  const addresses = new Set(Object.values(world.infrastructure.workstations).map((w) => w.mail));
  for (const e of s.events) {
    if (ids.has(e.id)) errs.push(`event ${e.id}: id が重複`);
    ids.add(e.id);
    if (e.action.kind === "file" && !world.infrastructure.workstations[e.action.workstation]) {
      errs.push(`event ${e.id}: 未定義の workstation ${e.action.workstation}`);
    }
    if (e.action.kind === "mail") {
      for (const t of e.action.to) if (!addresses.has(t)) errs.push(`event ${e.id}: 宛先 ${t} は World の誰のアドレスでもない`);
    }
    for (const m of (e.action.kind === "mail" ? e.action.body : "").matchAll(/\{\{service\.([a-z0-9_-]+)\.url\}\}/g)) {
      if (!world.infrastructure.services[m[1]]) errs.push(`event ${e.id}: 未定義の service ${m[1]}`);
    }
  }
  // 条件に書いたメールアドレスは、World の誰かのもの（または外部の送り手として events に出てくるもの）であること（綴りの誤りで永久に満たされない条件を防ぐ）
  const known = new Set(addresses);
  for (const e of s.events) if (e.action.kind === "mail") known.add(e.action.from);
  const checkCond = (c: Condition, where: string): void => {
    if ("all" in c) c.all.forEach((x) => checkCond(x, where));
    else if ("any" in c) c.any.forEach((x) => checkCond(x, where));
    else if ("mail_exists" in c) {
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
  for (const e of s.events) if (e.when) checkCond(e.when, `event ${e.id} の when`);
  if (errs.length) throw new ValidationError(`${file} が正しくありません:\n` + errs.map((e) => `  - ${e}`).join("\n"));
  return s;
}

export function loadWorld(file: string): { world: World; baseDir: string } {
  return { world: parseWorld(readYaml(file), file), baseDir: path.dirname(path.resolve(file)) };
}

export function loadScenario(file: string, world: World): Scenario {
  return parseScenario(readYaml(file), world, file);
}

export interface ResolvedWorld {
  world: World;
  resolved: {
    pleiad: { repo: string; ref: string; commit: string | null };
    shared_files: { path: string; bytes: number; sha256: string; content?: string; content_base64?: string }[];
    /** web_app サービス id → 実行用に絶対パスへ直した置き場。 */
    web_apps: Record<string, { path: string; port: number }>;
    actor_locations: Record<string, string>;
  };
}

/** World を実行できる形に解決する（相対パスを読み、ref を commit に固める）。resolveRef は差し替え可能。 */
export function resolveWorld(world: World, baseDir: string, resolveRef: (repo: string, ref: string) => string | null): ResolvedWorld {
  const shared = Object.values(world.infrastructure.services).find((s) => s.kind === "shared_folder");
  const pleiad = Object.values(world.infrastructure.services).find((s) => s.kind === "pleiad");
  const binarySource = /\.(ods|xlsx|xlsm|xls|odt|docx|pdf|png|jpe?g|gif|zip)$/i;
  const shared_files = (shared && shared.kind === "shared_folder" ? shared.files : []).map((f) => {
    let content = f.content;
    let content_base64 = f.content_base64;
    if (f.source) {
      const p = path.resolve(baseDir, f.source);
      let buf: Buffer;
      try {
        buf = fs.readFileSync(p);
      } catch (e) {
        throw new ValidationError(`shared_folder の source を読めません: ${p}: ${(e as Error).message}`);
      }
      if (binarySource.test(p) || buf.includes(0)) content_base64 = buf.toString("base64");
      else content = buf.toString("utf8");
    }
    const bytes = content_base64 !== undefined ? Buffer.from(content_base64, "base64") : Buffer.from(content ?? "", "utf8");
    if (content === undefined && content_base64 === undefined) throw new ValidationError(`shared_folder の ${f.path} に source・content・content_base64 のどれも無い`);
    return { path: f.path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), ...(content !== undefined ? { content } : {}), ...(content_base64 !== undefined ? { content_base64 } : {}) };
  });
  const web_apps: Record<string, { path: string; port: number }> = {};
  for (const [serviceId, s] of Object.entries(world.infrastructure.services)) {
    if (s.kind !== "web_app") continue;
    const p = path.resolve(baseDir, s.path);
    if (!fs.existsSync(path.join(p, "server.js"))) throw new ValidationError(`web_app ${serviceId}: server.js が無い: ${p}`);
    web_apps[serviceId] = { path: p, port: s.port };
  }
  const actor_locations: Record<string, string> = {};
  for (const a of world.actors) actor_locations[a.id] = world.infrastructure.workstations[a.workstation].location;
  // WORLDSIM_PLEIAD_REPO があれば、World の repo より先に使う（worktree や CI では置き場所が違うため）
  const repo = pleiad && pleiad.kind === "pleiad" ? process.env.WORLDSIM_PLEIAD_REPO || pleiad.repo : "";
  const ref = pleiad && pleiad.kind === "pleiad" ? pleiad.ref : "HEAD";
  return { world, resolved: { pleiad: { repo, ref, commit: resolveRef(repo, ref) }, shared_files, web_apps, actor_locations } };
}
