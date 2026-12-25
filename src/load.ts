// World / Scenario をディスクから読み、コンテナの実行環境で立てられる形にする。検証は core/validate.ts。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import type { Scenario, World } from "./core/schema.ts";
import { parseScenario as parseCoreScenario, parseWorld as parseCoreWorld, ValidationError } from "./core/validate.ts";
import { servicesOfKind, type SharedFolderService, type WebAppService } from "./parts/basic.ts";
import { defaultParts } from "./parts/index.ts";
import { findPleiad } from "./parts/pleiad.ts";

export { ValidationError };

function readYaml(file: string): unknown {
  try {
    return parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new ValidationError(`${file} を読めません: ${(e as Error).message}`);
  }
}

export function parseWorld(raw: unknown, file = "world"): World {
  const w = parseCoreWorld(raw, defaultParts(), file);
  // コンテナの実行環境は、対象アプリ・メール・共有フォルダーがそろった世界だけを立てる
  const kinds = new Set(Object.values(w.infrastructure.services).map((s) => s.kind));
  const missing = ["pleiad", "mailpit", "shared_folder"].filter((k) => !kinds.has(k));
  if (missing.length) throw new ValidationError(`${file} が正しくありません:\n` + missing.map((k) => `  - services に ${k} が要る（コンテナの実行環境）`).join("\n"));
  return w;
}

export function parseScenario(raw: unknown, world: World, file = "scenario"): Scenario {
  return parseCoreScenario(raw, world, defaultParts(), file);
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
  const web_apps: Record<string, { path: string; port: number }> = {};
  for (const [serviceId, s] of servicesOfKind<WebAppService>(world, "web_app")) {
    const p = path.resolve(baseDir, s.path);
    if (!fs.existsSync(path.join(p, "server.js"))) throw new ValidationError(`web_app ${serviceId}: server.js が無い: ${p}`);
    web_apps[serviceId] = { path: p, port: s.port };
  }
  const actor_locations: Record<string, string> = {};
  for (const a of world.actors) actor_locations[a.id] = world.infrastructure.workstations[a.workstation].location;
  // WORLDSIM_PLEIAD_REPO があれば、World の repo より先に使う（worktree や CI では置き場所が違うため）
  const repo = pleiad ? process.env.WORLDSIM_PLEIAD_REPO || pleiad.repo : "";
  const ref = pleiad?.ref ?? "HEAD";
  return { world, resolved: { pleiad: { repo, ref, commit: resolveRef(repo, ref) }, shared_files, web_apps, actor_locations } };
}
