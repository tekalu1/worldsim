// 載せるアプリのコンテナの書き方。Docker Compose の service の書き方のうち、世界の中で安全に立てられる項目だけを受け付ける。
// World の YAML に直接書いたものも、取り込んだ compose のファイルも、ここを通る。世界の外（ホストのポート・フォルダー・Docker）に届く指定は、立てる前に誤りにする。
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import type { AiStandIn } from "../standin.ts";

export interface Mount {
  /** volume は名前付きボリューム（アプリごと。"shared" だけは世界の共有フォルダー）。bind はアプリのフォルダーの中の読み取り専用。 */
  type: "volume" | "bind";
  source: string;
  target: string;
  read_only: boolean;
}

export interface BuildSpec {
  /** ビルドの文脈（絶対パス）。 */
  context: string;
  /** context からの相対。 */
  dockerfile: string;
  args: Record<string, string>;
  target?: string;
  /** git の版。指定すると、作業中のファイルではなく、その版の context を使う（解決した commit を入れる）。 */
  ref?: string;
  /** context がリポジトリのとき、版から取り出すパス（省くと context の全部）。 */
  paths?: string[];
  /** WorldSim が持つ Dockerfile（docker/<recipe>.Dockerfile）で作る。版のタグは commit で決まる。 */
  recipe?: "pleiad";
  /** AI の代役の差し替え（Pleiad の部品だけが使う）。 */
  stand_in?: AiStandIn;
}

export interface ContainerSpec {
  image?: string;
  build?: BuildSpec;
  command?: string | string[];
  entrypoint?: string | string[];
  environment: Record<string, string>;
  volumes: Mount[];
  healthcheck?: Record<string, unknown>;
  depends_on: Record<string, { condition: string }>;
  user?: string;
  working_dir?: string;
  tmpfs?: string[];
  shm_size?: string | number;
  init?: boolean;
  restart?: string;
  mem_limit?: string | number;
}

/** 1 か所の書き方（上書きに使うので、書かれた項目だけを持つ）。 */
export type ContainerPatch = Partial<ContainerSpec>;

export interface ParseContext {
  /** 相対パスの基準。bind の元とビルドの文脈は、この中だけ。 */
  dir: string;
  /** 誤りの文の頭（services.x.containers.web など）。 */
  where: string;
  /** compose のファイルから取り込んだもの。世界の中で意味を持たない項目（ports など）は、誤りにせず使わない。 */
  imported: boolean;
  errors: string[];
  notes: string[];
}

const PLAIN_KEYS = ["user", "working_dir", "shm_size", "init", "restart", "mem_limit"] as const;
/** 世界の中では意味が無い項目（取り込んだ compose では読み飛ばす）。 */
const IGNORED: Record<string, string> = {
  ports: "ホストのポートは開けない。画面のポートは web.port に書く",
  expose: "世界の中では全部のポートに届く。画面のポートは web.port に書く",
  networks: "ネットワークは世界の側で作る",
  container_name: "コンテナの名前は世界の側で付ける",
  hostname: "世界の中の名前は、サービスの id とコンテナの名前",
  labels: "使わない",
  logging: "使わない",
  deploy: "使わない",
  pull_policy: "使わない",
  stop_grace_period: "使わない",
  links: "depends_on を使う",
};
/** 世界の外に届く・コンテナに強い権限を渡す項目。 */
const DANGEROUS: Record<string, string> = {
  privileged: "特権のコンテナは使えない",
  cap_add: "権限（capability）は足せない",
  devices: "ホストの装置は渡せない",
  device_cgroup_rules: "ホストの装置は渡せない",
  gpus: "ホストの装置は渡せない",
  security_opt: "コンテナの隔離は緩められない",
  network_mode: "ネットワークは世界の中のものだけ（外にもホストにも出ない）",
  extra_hosts: "世界の外の名前や、ホストを指す名前は足せない",
  external_links: "世界の外のコンテナにはつながらない",
  pid: "ホストや他のコンテナの名前空間は使えない",
  ipc: "ホストや他のコンテナの名前空間は使えない",
  uts: "ホストの名前空間は使えない",
  userns_mode: "ホストの名前空間は使えない",
  cgroup: "ホストの名前空間は使えない",
  cgroup_parent: "使えない",
  runtime: "使えない",
  group_add: "使えない",
  sysctls: "カーネルの設定は変えられない",
  volumes_from: "別のコンテナの置き場は借りられない。同じ名前の volumes を書く",
  secrets: "ホストのファイルを渡す形は使えない。environment で渡す",
  configs: "ホストのファイルを渡す形は使えない。environment か、読み取り専用の volumes で渡す",
  extends: "1 つのファイルに書き下すか、World の containers で上書きする",
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const empty = (v: unknown) => v === undefined || v === null || v === false || (Array.isArray(v) && v.length === 0) || (isObject(v) && Object.keys(v).length === 0);

/** 実在するパスが dir の中か（リンクをたどった先で見る）。 */
export function insideDir(dir: string, p: string): boolean {
  const rel = path.relative(fs.realpathSync(dir), fs.realpathSync(p));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** ${VAR}・${VAR:-既定} を置き換える（compose と同じ書き方）。ホストの環境変数は使わない（鍵が世界の中に入らないように）。 */
export function interpolate(value: unknown, vars: Record<string, string>, missing: Set<string>): unknown {
  if (Array.isArray(value)) return value.map((v) => interpolate(v, vars, missing));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v, vars, missing)]));
  if (typeof value !== "string") return value;
  return value.replace(/\$(?:(\$)|\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])([^}]*))?\}|([A-Za-z_][A-Za-z0-9_]*))/g, (_m, dollar, braced, op, arg, bare) => {
    if (dollar) return "$";
    const name = braced ?? bare;
    const v = vars[name];
    const set = v !== undefined && (!op?.startsWith(":") || v !== "");
    if (op?.endsWith("-")) return set ? v : arg;
    if (op?.endsWith("+")) return set ? arg : "";
    if (set) return v;
    if (v === undefined || op?.endsWith("?")) missing.add(name);
    return v ?? "";
  });
}

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

/** "K=V" の並びか、キーと値の組。値の無いもの（ホストの環境変数を引き継ぐ書き方）は誤り。 */
function parsePairs(raw: unknown, where: string, errors: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const s = String(item);
      const at = s.indexOf("=");
      if (at < 0) errors.push(`${where}: ${s} に値が無い。ホストの環境変数は渡さないので、${s}=値 と書く`);
      else out[s.slice(0, at)] = s.slice(at + 1);
    }
  } else if (isObject(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (v === null || v === undefined) errors.push(`${where}: ${k} に値が無い。ホストの環境変数は渡さないので、値を書く`);
      else if (isObject(v) || Array.isArray(v)) errors.push(`${where}: ${k} の値は文字か数にする`);
      else out[k] = String(v);
    }
  } else errors.push(`${where}: キーと値の組か、"K=V" の並びで書く`);
  return out;
}

const stringOrList = (v: unknown) => (Array.isArray(v) ? v.map(String) : String(v));

function parseMount(raw: unknown, c: ParseContext, tmpfs: string[]): Mount | null {
  const where = `${c.where}.volumes`;
  let source = "";
  let target = "";
  let type: string | undefined;
  let readOnly = false;
  if (typeof raw === "string") {
    // ドライブ名の ":" は区切りにしない
    const drive = /^[A-Za-z]:(?=[\\/])/.exec(raw)?.[0] ?? "";
    const parts = raw.slice(drive.length).split(":");
    parts[0] = drive + parts[0];
    if (parts.length === 1) [target] = parts;
    else {
      [source, target] = parts;
      readOnly = (parts[2] ?? "").split(",").includes("ro");
    }
  } else if (isObject(raw)) {
    type = raw.type === undefined ? undefined : String(raw.type);
    source = raw.source === undefined ? "" : String(raw.source);
    target = String(raw.target ?? "");
    readOnly = raw.read_only === true;
  }
  if (!target.startsWith("/")) {
    c.errors.push(`${where}: コンテナの中の置き場は / で始まるパスで書く: ${JSON.stringify(raw)}`);
    return null;
  }
  target = target.length > 1 ? target.replace(/\/+$/, "") : target;
  if (type === "tmpfs") {
    tmpfs.push(target);
    return null;
  }
  if (type !== undefined && type !== "volume" && type !== "bind") {
    c.errors.push(`${where}: ${type} の mount は使えない（名前付きボリュームか、読み取り専用のファイルだけ）`);
    return null;
  }
  if (/docker\.sock|docker_engine/.test(`${source} ${target}`)) {
    c.errors.push(`${where}: Docker のソケットは渡せない: ${source} → ${target}`);
    return null;
  }
  const isPath = type === "bind" || (type === undefined && /^(\.|\/|~|[A-Za-z]:[\\/]|\\\\)/.test(source));
  if (!isPath) {
    // 名前の無い置き場は、置いた場所から名前を作る（版を替えても分岐しても残るように）
    const name = source || `at${target.replace(/[^A-Za-z0-9]+/g, "-")}`;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
      c.errors.push(`${where}: ボリュームの名前が正しくない: ${name}`);
      return null;
    }
    return { type: "volume", source: name.toLowerCase(), target, read_only: readOnly };
  }
  if (source.startsWith("~")) {
    c.errors.push(`${where}: ホストの自分のフォルダーは渡せない: ${source}`);
    return null;
  }
  const abs = path.resolve(c.dir, source);
  if (!fs.existsSync(abs)) {
    c.errors.push(`${where}: ${source} が無い（${abs}）`);
    return null;
  }
  if (!insideDir(c.dir, abs)) {
    c.errors.push(`${where}: ${source} はアプリのフォルダー（${c.dir}）の外。中に置くか、services の dir を見直す`);
    return null;
  }
  if (!readOnly) {
    c.errors.push(`${where}: ホストのフォルダーには書かせない。読むだけなら末尾に :ro を付ける。書くなら名前付きボリュームにする: ${source} → ${target}`);
    return null;
  }
  return { type: "bind", source: abs, target, read_only: true };
}

function parseBuild(raw: unknown, c: ParseContext): BuildSpec | undefined {
  const where = `${c.where}.build`;
  const b = typeof raw === "string" ? { context: raw } : raw;
  if (!isObject(b)) {
    c.errors.push(`${where}: フォルダーか { context, dockerfile, args, target, ref } で書く`);
    return undefined;
  }
  const unknown = Object.keys(b).filter((k) => !["context", "dockerfile", "args", "target", "ref"].includes(k) && !k.startsWith("x-") && !empty(b[k]));
  if (unknown.length) c.errors.push(`${where}: ${unknown.join(", ")} は使えない（使えるのは context・dockerfile・args・target・ref）`);
  const context = String(b.context ?? ".");
  if (/^[a-z+]+:\/\//i.test(context) || context.startsWith("git@")) {
    c.errors.push(`${where}: context は手元のフォルダーにする: ${context}`);
    return undefined;
  }
  const abs = path.resolve(c.dir, context);
  const dockerfile = String(b.dockerfile ?? "Dockerfile");
  if (!fs.existsSync(abs)) c.errors.push(`${where}: context が無い: ${abs}`);
  else if (!insideDir(c.dir, abs)) c.errors.push(`${where}: context はアプリのフォルダー（${c.dir}）の中にする: ${context}`);
  else if (b.ref === undefined && !fs.existsSync(path.resolve(abs, dockerfile))) c.errors.push(`${where}: Dockerfile が無い: ${path.resolve(abs, dockerfile)}`);
  else if (b.ref === undefined && !insideDir(c.dir, path.resolve(abs, dockerfile))) c.errors.push(`${where}: dockerfile はアプリのフォルダーの中にする: ${dockerfile}`);
  return {
    context: abs,
    dockerfile,
    args: b.args === undefined ? {} : parsePairs(b.args, `${where}.args`, c.errors),
    ...(b.target !== undefined ? { target: String(b.target) } : {}),
    ...(b.ref !== undefined ? { ref: String(b.ref) } : {}),
  };
}

/** compose の service 1 つ分を読む。誤りは c.errors に積む。 */
export function parseContainer(raw: unknown, c: ParseContext): ContainerPatch {
  if (!isObject(raw)) {
    c.errors.push(`${c.where}: 項目の組で書く`);
    return {};
  }
  const out: ContainerPatch = {};
  const tmpfs: string[] = [];
  let envFile: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith("x-")) continue;
    if (key in DANGEROUS) {
      if (!empty(value)) c.errors.push(`${c.where}.${key}: ${DANGEROUS[key]}。この指定を消す`);
      continue;
    }
    if (key in IGNORED) {
      if (empty(value)) continue;
      if (c.imported) c.notes.push(`${c.where}.${key} は使わない（${IGNORED[key]}）`);
      else c.errors.push(`${c.where}.${key}: ${IGNORED[key]}。この指定を消す`);
      continue;
    }
    if (key === "image") out.image = String(value);
    else if (key === "build") out.build = parseBuild(value, c);
    else if (key === "command" || key === "entrypoint") {
      if (value !== null) out[key] = stringOrList(value);
    } else if (key === "environment") out.environment = parsePairs(value, `${c.where}.environment`, c.errors);
    else if (key === "env_file") {
      for (const item of Array.isArray(value) ? value : [value]) {
        const rel = String(isObject(item) ? item.path : item);
        const file = path.resolve(c.dir, rel);
        if (!fs.existsSync(file)) {
          if (!(isObject(item) && item.required === false)) c.errors.push(`${c.where}.env_file: ${rel} が無い`);
        } else if (!insideDir(c.dir, file)) c.errors.push(`${c.where}.env_file: ${rel} はアプリのフォルダーの外`);
        else envFile = { ...envFile, ...parseEnvFile(fs.readFileSync(file, "utf8")) };
      }
    } else if (key === "volumes") {
      if (!Array.isArray(value)) c.errors.push(`${c.where}.volumes: 並びで書く`);
      else out.volumes = value.map((v) => parseMount(v, c, tmpfs)).filter((m): m is Mount => m !== null);
    } else if (key === "tmpfs") tmpfs.push(...[value].flat().map((v) => String(v).split(":")[0]));
    else if (key === "healthcheck") {
      if (!isObject(value)) c.errors.push(`${c.where}.healthcheck: 項目の組で書く`);
      else out.healthcheck = value;
    } else if (key === "depends_on") {
      out.depends_on = Array.isArray(value)
        ? Object.fromEntries(value.map((n) => [String(n), { condition: "service_started" }]))
        : Object.fromEntries(Object.entries(isObject(value) ? value : {}).map(([n, d]) => [n, { condition: String((isObject(d) && d.condition) || "service_started") }]));
    } else if (key === "cap_drop") continue;
    else if ((PLAIN_KEYS as readonly string[]).includes(key)) (out as Record<string, unknown>)[key] = value;
    else c.errors.push(`${c.where}.${key}: この項目は使えない（使えるのは image・build・command・entrypoint・environment・env_file・volumes・tmpfs・healthcheck・depends_on・${PLAIN_KEYS.join("・")}）`);
  }
  if (Object.keys(envFile).length) out.environment = { ...envFile, ...out.environment };
  if (tmpfs.length) out.tmpfs = tmpfs;
  return out;
}

/** 上書き: environment はキーごと、volumes は置き場ごと、depends_on は相手ごとに重ねる。ほかは置き換える。 */
export function mergeContainer(base: ContainerPatch, over: ContainerPatch): ContainerPatch {
  const out: ContainerPatch = { ...base, ...over };
  // image を書けばビルドをやめ、build を書けば image を使わない
  if (over.image !== undefined && over.build === undefined) delete out.build;
  if (over.build !== undefined && over.image === undefined) delete out.image;
  if (base.environment || over.environment) out.environment = { ...base.environment, ...over.environment };
  if (base.depends_on || over.depends_on) out.depends_on = { ...base.depends_on, ...over.depends_on };
  if (base.volumes && over.volumes) out.volumes = [...base.volumes.filter((b) => !over.volumes!.some((o) => o.target === b.target)), ...over.volumes];
  return out;
}

/** 取り込んだ compose のファイル。service の並びを返す（使う側でコンテナとして読む）。 */
export function readComposeFile(file: string, vars: Record<string, string>, c: Pick<ParseContext, "errors" | "notes" | "where">): Record<string, unknown> {
  let doc: unknown;
  try {
    doc = parse(fs.readFileSync(file, "utf8"), { merge: true });
  } catch (e) {
    c.errors.push(`${c.where}: compose のファイルを読めない: ${file}: ${(e as Error).message}`);
    return {};
  }
  if (!isObject(doc) || !isObject(doc.services)) {
    c.errors.push(`${c.where}: compose のファイルに services が無い: ${file}`);
    return {};
  }
  if (doc.include !== undefined) c.errors.push(`${c.where}: include は使えない。1 つのファイルにまとめる`);
  const envPath = path.join(path.dirname(file), ".env");
  const all = { ...(fs.existsSync(envPath) ? parseEnvFile(fs.readFileSync(envPath, "utf8")) : {}), ...vars };
  const missing = new Set<string>();
  const services = interpolate(doc.services, all, missing) as Record<string, unknown>;
  if (missing.size) c.errors.push(`${c.where}: compose のファイルの ${[...missing].map((n) => `\${${n}}`).join(", ")} に値が無い。services の vars に書く（ホストの環境変数は使わない）`);
  // 名前付きボリュームは、名前だけのもの（driver_opts などでホストのフォルダーを指せる書き方は使わせない）
  for (const [name, def] of Object.entries(isObject(doc.volumes) ? doc.volumes : {})) {
    const extra = Object.keys(isObject(def) ? def : {}).filter((k) => k !== "labels" && !k.startsWith("x-"));
    if (extra.length) c.errors.push(`${c.where}: volumes.${name} の ${extra.join(", ")} は使えない（名前だけのボリュームにする。ホストのフォルダーや外のボリュームは指せない）`);
  }
  // profiles の付いた service は、compose でも指定しなければ立たない
  for (const [name, s] of Object.entries(services)) {
    if (isObject(s) && !empty(s.profiles)) {
      c.notes.push(`${c.where}: ${name} は profiles 付きなので立てない`);
      delete services[name];
    } else if (isObject(s)) delete s.profiles;
  }
  return services;
}
