// World / Scenario をディスクから読み、コンテナの実行環境で立てられる形にする。検証は core/validate.ts。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import type { Scenario, World } from "./core/schema.ts";
import { parseScenario as parseCoreScenario, parseWorld as parseCoreWorld, ValidationError } from "./core/validate.ts";
import { INITIAL_VERSION, resolveApp, type AppService, type AppSpec } from "./parts/app.ts";
import { servicesOfKind, type SharedFolderService } from "./parts/basic.ts";
import { defaultParts } from "./parts/index.ts";
import { findPleiad, pleiadApp, type PleiadService } from "./parts/pleiad.ts";

export { ValidationError };

function readYaml(file: string): unknown {
  try {
    return parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new ValidationError(`${file} を読めません: ${(e as Error).message}`);
  }
}

/** メールと共有フォルダーだけの世界は、メモリの上で動く。それ以外の部品（対象のアプリ）があれば、コンテナが要る。 */
export const needsContainers = (world: World): boolean => Object.values(world.infrastructure.services).some((s) => s.kind !== "mailpit" && s.kind !== "shared_folder");

export function parseWorld(raw: unknown, file = "world"): World {
  const w = parseCoreWorld(raw, defaultParts(), file);
  if (!needsContainers(w)) return w;
  // コンテナの実行環境は、メール・共有フォルダーと、対象のアプリがそろった世界だけを立てる
  const kinds = new Set(Object.values(w.infrastructure.services).map((s) => s.kind));
  const errs = ["mailpit", "shared_folder"].filter((k) => !kinds.has(k)).map((k) => `services に ${k} が要る（コンテナの実行環境）`);
  if (!kinds.has("app") && !kinds.has("pleiad")) errs.push("services に対象のアプリ（kind: app）が要る");
  const taken = new Set([...Object.keys(w.infrastructure.workstations), "shared-init"]);
  for (const id of Object.keys(w.infrastructure.services)) if (taken.has(id)) errs.push(`service ${id}: この名前は端末などで使っているので、別の id にする`);
  if (errs.length) throw invalid(file, errs);
  return w;
}

const invalid = (file: string, lines: string[]) => new ValidationError(`${file} が正しくありません:\n` + lines.map((e) => `  - ${e}`).join("\n"));

export function parseScenario(raw: unknown, world: World, file = "scenario"): Scenario {
  const s = parseCoreScenario(raw, world, defaultParts(), file);
  const errs = s.events.flatMap((e) => checkAppChange(world, e.action as any).map((m) => `event ${e.id}: ${m}`));
  if (errs.length) throw invalid(file, errs);
  return s;
}

type Changeable = { kind: string; versions?: Record<string, unknown>; permissions?: Record<string, unknown> };

/** 版の入れ替えと権限の変更が、World のアプリに定義のあるものか（イメージを作る前に分かる誤り）。 */
function checkAppChange(world: World, a: { kind: string; service?: string; ref?: string; grant?: string[]; revoke?: string[] }): string[] {
  const services = world.infrastructure.services as Record<string, Changeable>;
  const names = (o: object | undefined) => Object.keys(o ?? {});
  if (a.kind === "app_version") {
    const svc = services[a.service!];
    if (svc.kind !== "app" && svc.kind !== "pleiad") return [`${a.service} はアプリではない（版を入れ替えられるのは kind: app と pleiad）`];
    const versions = [INITIAL_VERSION, ...names(svc.versions)];
    return versions.includes(a.ref!) ? [] : [`${a.service} に版 ${a.ref} が無い。services.${a.service}.versions に書く（今ある版: ${versions.join(", ")}）`];
  }
  if (a.kind !== "permission_change") return [];
  const all = [...(a.grant ?? []), ...(a.revoke ?? [])];
  const owners = Object.entries(services).filter(([, s]) => s.kind === "app" && names(s.permissions).length);
  return all.flatMap((p) => {
    const found = owners.filter(([id, s]) => (!a.service || id === a.service) && names(s.permissions).includes(p));
    if (found.length === 1) return [];
    if (found.length > 1) return [`権限 ${p} は ${found.map(([id]) => id).join(" と ")} にある。service を書く`];
    const known = owners.map(([id, s]) => `${id}: ${names(s.permissions).join(", ")}`).join(" / ");
    return [`${a.service ? `${a.service} に` : ""}権限 ${p} の定義が無い。services の permissions に grant と revoke の手を書く（今ある権限: ${known || "なし"}）`];
  });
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
    /** サービス id → 立てる形（kind: app と pleiad）。 */
    apps: Record<string, AppSpec>;
    actor_locations: Record<string, string>;
  };
}

/** World を実行できる形に解決する（相対パスを読み、ref を commit に固める）。resolveRef は差し替え可能。 */
export function resolveWorld(world: World, baseDir: string, resolveRef: (repo: string, ref: string) => string | null): ResolvedWorld {
  const shared = servicesOfKind<SharedFolderService>(world, "shared_folder")[0]?.[1];
  const pleiad = findPleiad(world)?.service;
  const binarySource = /\.(ods|xlsx|xlsm|xls|odt|docx|pdf|png|jpe?g|gif|zip)$/i;
  const shared_files = (shared?.files ?? []).map((f) => {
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
  const actor_locations: Record<string, string> = {};
  for (const a of world.actors) actor_locations[a.id] = world.infrastructure.workstations[a.workstation].location;
  // WORLDSIM_PLEIAD_REPO があれば、World の repo より先に使う（worktree や CI では置き場所が違うため）
  const repo = pleiad ? process.env.WORLDSIM_PLEIAD_REPO || pleiad.repo : "";
  const ref = pleiad?.ref ?? "HEAD";
  const commit = pleiad ? resolveRef(repo, ref) : null;

  const apps: Record<string, AppSpec> = {};
  const errs: string[] = [];
  for (const [id, s] of Object.entries(world.infrastructure.services)) {
    if (s.kind === "app") apps[id] = resolveApp(id, s as unknown as AppService, baseDir, resolveRef, errs);
    else if (s.kind === "pleiad") apps[id] = pleiadApp(id, s as unknown as PleiadService, repo, commit, resolveRef, errs, baseDir);
  }
  // 画面のコンテナはサービス id の名前、ほかは「id-名前」で立つ。重なる名前は立てられない
  const used = new Set([...Object.keys(world.infrastructure.services), ...Object.keys(world.infrastructure.workstations), "shared-init"]);
  for (const [id, app] of Object.entries(apps)) {
    for (const name of new Set([app.containers, ...Object.values(app.versions).map((v) => v.containers)].flatMap(Object.keys))) {
      if (name === app.web.container) continue;
      if (used.has(`${id}-${name}`)) errs.push(`services.${id}: コンテナ ${name} は ${id}-${name} という名前で立つが、ほかで使っている`);
    }
  }
  if (errs.length) throw invalid("world", errs);
  return { world, resolved: { pleiad: { repo, ref, commit }, shared_files, apps, actor_locations } };
}
