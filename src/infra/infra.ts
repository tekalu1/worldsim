import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ResolvedWorld } from "../load.ts";
import type { BusyState } from "./busy-clock.ts";
import { appServiceName, appVolumeKey, containerName, generateCompose, projectName, type ComposeApp } from "./compose.ts";
import { docker, dockerOk, exec, removeProject, type ExecOptions } from "./docker.ts";
import { connectWorkstation, type RpcClient, type RpcEvent } from "./rpc.ts";
import { waitScreen } from "./ready.ts";
import { SEED_SCRIPT, seedCopy } from "./seed.ts";
import { applyStandIn, SETUP_FILE, standInHash, type AiStandIn } from "../standin.ts";
import { workstationApps } from "../core/schema.ts";
import { INITIAL_VERSION, type AppSpec, type Step } from "../parts/app.ts";
import type { BuildSpec, ContainerSpec, Mount } from "../parts/containers.ts";
import type { PleiadService } from "../parts/pleiad.ts";

/** WorldSim の置き場所（docker/・workstation/・.cache/）。どのフォルダーから打っても同じになるように、このファイルの場所から探す。 */
export function findRoot(from = path.dirname(fileURLToPath(import.meta.url))): string {
  let d = path.resolve(from);
  for (;;) {
    const pj = path.join(d, "package.json");
    if (fs.existsSync(pj)) {
      try {
        if (JSON.parse(fs.readFileSync(pj, "utf8")).name === "worldsim") return d;
      } catch {}
    }
    const up = path.dirname(d);
    if (up === d) throw new Error("worldsim のルート（package.json）が見つからない");
    d = up;
  }
}

export const toSlash = (p: string) => p.replace(/\\/g, "/");

/** git の ref を commit に固める。解決できなければ null。 */
export function gitResolveRef(repo: string, ref: string): string | null {
  const r = spawnSync("git", ["-C", repo, "rev-parse", "--verify", `${ref}^{commit}`], { encoding: "utf8", windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

export interface Timings {
  app_images_ms: number | null;
  app_images_cached: boolean;
  workstation_build_ms: number | null;
  workstation_build_cached: boolean;
  desktop_workstation_build_ms: number | null;
  desktop_workstation_build_cached: boolean;
  compose_up_ms: number | null;
  workstations_ready_ms: number | null;
  apps_ready_ms: number | null;
  setup_ms: number | null;
  up_to_ready_ms: number | null;
  down_volumes_ms: number | null;
  reset_total_ms: number | null;
}

export interface StepResult {
  step: string;
  ok: boolean;
  detail: string;
}

const sha = (s: string, n = 12) => createHash("sha256").update(s).digest("hex").slice(0, n);
const tail = (s: string, n = 600) => s.trim().slice(-n);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** イメージの名前。取ってくるものはそのまま、作るものは作り方から決める。 */
export function imageTag(appId: string, name: string, c: ContainerSpec, recipeHash = ""): string {
  const b = c.build;
  if (!b) return c.image!;
  // WorldSim の Dockerfile で作るものは、Dockerfile を直したら作り直すように中身のハッシュも入れる
  if (b.recipe) return `worldsim/${b.recipe}:${(b.ref ?? "").slice(0, 12)}${recipeHash ? `-d${recipeHash}` : ""}${b.stand_in ? `-si${standInHash(b.stand_in)}` : ""}`;
  return `worldsim/app-${appId}-${name.toLowerCase()}:${sha(JSON.stringify(b))}`;
}

/** イメージが宣言している置き場のうち、書き忘れているものにも名前付きボリュームを当てる（版の入れ替えと分岐で消えないように）。 */
export function coverImageVolumes(name: string, c: ContainerSpec, declared: string[]): ContainerSpec {
  const covered = new Set([...c.volumes.map((m) => m.target), ...(c.tmpfs ?? [])]);
  const extra: Mount[] = declared
    .map((p) => p.replace(/(.)\/+$/, "$1"))
    .filter((p) => !covered.has(p))
    .sort()
    .map((target) => ({ type: "volume", source: `${name}${target.replace(/[^A-Za-z0-9]+/g, "-")}`.toLowerCase(), target, read_only: false }));
  return extra.length ? { ...c, volumes: [...c.volumes, ...extra] } : c;
}

export class Infra {
  readonly project: string;
  readonly composeFile: string;
  readonly timings: Timings = {
    app_images_ms: null,
    app_images_cached: false,
    workstation_build_ms: null,
    workstation_build_cached: false,
    desktop_workstation_build_ms: null,
    desktop_workstation_build_cached: false,
    compose_up_ms: null,
    workstations_ready_ms: null,
    apps_ready_ms: null,
    setup_ms: null,
    up_to_ready_ms: null,
    down_volumes_ms: null,
    reset_total_ms: null,
  };
  workstationImage = "";
  desktopWorkstationImage = "";
  /** アプリごとの今の版（書かれていなければ始めの版）。分岐では控えの版にする。 */
  appVersions: Record<string, string> = {};
  /** URL に持つトークン（アプリごと）。分岐では控えの値に固定する。 */
  tokens: Record<string, string> = {};
  private outDir: string;
  private rpcs = new Map<string, RpcClient>();
  private imageVolumes = new Map<string, string[]>();
  private usedVolumes = new Set<string>();

  constructor(
    private rw: ResolvedWorld,
    readonly runId: string,
    outDir: string,
    private root = findRoot(),
    /** 中止の合図。立ち上げと準備の手を途中でやめる（片付けはやめない）。 */
    private signal?: AbortSignal,
  ) {
    if (!rw.resolved.apps) throw new Error("この記録の resolved_world.json は前の版の形で、世界を立て直せない。実走し直して記録を作る");
    this.outDir = path.resolve(outDir); // compose の bind mount は絶対パスが要る
    this.project = projectName(runId);
    this.composeFile = path.join(outDir, "compose.yaml");
  }

  private get services() {
    return this.rw.world.infrastructure.services;
  }
  get apps(): Record<string, AppSpec> {
    return this.rw.resolved.apps;
  }
  get mailId(): string {
    return Object.keys(this.services).find((k) => this.services[k].kind === "mailpit")!;
  }
  /** Pleiad のサービスの id（無い世界では undefined）。 */
  get pleiadId(): string {
    return Object.keys(this.services).find((k) => this.services[k].kind === "pleiad")!;
  }
  get standIn(): AiStandIn | undefined {
    const s = this.services[this.pleiadId];
    return s?.kind === "pleiad" ? (s as unknown as PleiadService).ai_stand_in : undefined;
  }
  /** Pleiad のトークン（世界の中の管理者の設定にだけ使う。記録には残さない）。 */
  get token(): string {
    const t = this.tokens[this.pleiadId];
    if (!t) throw new Error("Pleiad のトークンが未取得");
    return t;
  }

  /** 管理者が前もって済ませた設定を、Pleiad の中から置く（条件 B など）。 */
  async pleiadConfig(input: { login: boolean; work_folder?: string; first_message?: string }): Promise<any> {
    const r = await exec("docker", ["exec", "-i", this.container(this.pleiadId), "node", `/app/${SETUP_FILE}`], {
      timeoutMs: 180_000,
      signal: this.signal,
      input: JSON.stringify({ ...input, token: this.token }),
    });
    if (r.code !== 0) throw new Error(`Pleiad の事前設定が失敗: ${(r.stderr || r.stdout).slice(-600)}`);
    return JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}");
  }
  container = (svc: string) => containerName(this.runId, svc);

  /** 中止の合図で終わらせてよい docker の手。中止された後は何も始めない。 */
  private async step(args: string[], opts: ExecOptions = {}, run = docker) {
    this.signal?.throwIfAborted();
    const r = await run(args, { ...opts, signal: this.signal });
    this.signal?.throwIfAborted();
    return r;
  }

  private tag(appId: string, name: string, c: ContainerSpec): string {
    const recipe = c.build?.recipe;
    return imageTag(appId, name, c, recipe ? sha(fs.readFileSync(path.join(this.root, "docker", `${recipe}.Dockerfile`), "utf8"), 8) : "");
  }

  /** いまの版のコンテナ。 */
  containersOf(appId: string, version = this.appVersions[appId] ?? INITIAL_VERSION): Record<string, ContainerSpec> {
    const app = this.apps[appId];
    if (version === INITIAL_VERSION) return app.containers;
    const v = app.versions[version];
    if (!v) throw new Error(`${appId} に版 ${version} が無い（${[INITIAL_VERSION, ...Object.keys(app.versions)].join(", ")}）`);
    return v.containers;
  }

  /** いまの版の「アプリの id/コンテナ」→ イメージ。 */
  appImages(): Record<string, string> {
    return Object.fromEntries(
      Object.keys(this.apps).flatMap((id) => Object.entries(this.containersOf(id)).map(([name, c]) => [appServiceName(id, name, this.apps[id].web.container), this.tag(id, name, c)])),
    );
  }

  /** 世界に立てうる全部の版のコンテナ（イメージは始める前にそろえる）。 */
  private allContainers(): { appId: string; name: string; c: ContainerSpec; tag: string }[] {
    const out = new Map<string, { appId: string; name: string; c: ContainerSpec; tag: string }>();
    for (const [appId, app] of Object.entries(this.apps)) {
      for (const containers of [app.containers, ...Object.values(app.versions).map((v) => v.containers)]) {
        for (const [name, c] of Object.entries(containers)) {
          if (c.build?.recipe && !c.build.ref) throw new Error(`Pleiad の ref を解決できない: ${c.build.context}`);
          const tag = this.tag(appId, name, c);
          out.set(tag, { appId, name, c, tag });
        }
      }
    }
    return [...out.values()];
  }

  private workstationTags(): string {
    const wsDir = path.join(this.root, "workstation");
    const h = createHash("sha256");
    for (const f of ["Dockerfile", "package.json", "agent.mjs", "clock.c", "picker.mjs", "refs.mjs", "screen.mjs"]) h.update(fs.readFileSync(path.join(wsDir, f)));
    const baseTag = h.digest("hex").slice(0, 12);
    this.workstationImage = `worldsim/workstation:${baseTag}`;
    const dh = createHash("sha256").update(baseTag);
    for (const f of ["Dockerfile.desktop", "atspi_dump.py", "desktop-session.sh"]) {
      const fp = path.join(wsDir, f);
      if (fs.existsSync(fp)) dh.update(fs.readFileSync(fp));
    }
    this.desktopWorkstationImage = `worldsim/workstation-desktop:${dh.digest("hex").slice(0, 12)}`;
    return wsDir;
  }

  hasDesktopWorkstation(): boolean {
    return Object.values(this.rw.world.infrastructure.workstations).some((w) => w.kind === "desktop" || workstationApps(w).includes("libreoffice"));
  }

  /** 控えに取るボリューム（compose の中の名前）。 */
  volumeKeys(): string[] {
    return ["mailpit-data", "shared", ...Object.keys(this.rw.world.infrastructure.workstations).map((id) => `home-${id}`), ...[...this.usedVolumes].sort()];
  }

  private async exists(image: string): Promise<boolean> {
    return (await this.step(["image", "inspect", image])).code === 0;
  }

  private async readImageVolumes(tag: string): Promise<void> {
    const r = await this.step(["image", "inspect", "--format", "{{json .Config.Volumes}}", tag], {}, dockerOk);
    this.imageVolumes.set(tag, Object.keys(JSON.parse(r.stdout.trim()) ?? {}));
  }

  /** 別の Infra が用意したイメージを使う（並列の試行。ビルドを重ねない）。 */
  async useImages(): Promise<void> {
    this.workstationTags();
    const need = [this.workstationImage, ...(this.hasDesktopWorkstation() ? [this.desktopWorkstationImage] : []), ...this.allContainers().map((x) => x.tag)];
    for (const img of need) if (!(await this.exists(img))) throw new Error(`イメージが無い: ${img}`);
    for (const { tag } of this.allContainers()) await this.readImageVolumes(tag);
    this.timings.workstation_build_cached = true;
    this.timings.desktop_workstation_build_cached = true;
    this.timings.app_images_cached = true;
  }

  /** イメージを用意する（アプリは取ってくるか作る。Workstation は内容ハッシュのタグで）。 */
  async prepareImages(log: (m: string) => void = () => {}): Promise<void> {
    const wsDir = this.workstationTags();
    if (await this.exists(this.workstationImage)) {
      this.timings.workstation_build_cached = true;
    } else {
      log(`Workstation イメージをビルド: ${this.workstationImage}`);
      const r = await this.step(["build", "-t", this.workstationImage, wsDir], { timeoutMs: 900_000 }, dockerOk);
      this.timings.workstation_build_ms = r.ms;
    }
    if (this.hasDesktopWorkstation()) {
      if (await this.exists(this.desktopWorkstationImage)) {
        this.timings.desktop_workstation_build_cached = true;
      } else {
        log(`desktop Workstation イメージをビルド: ${this.desktopWorkstationImage}`);
        const r = await this.step(["build", "--build-arg", `BASE_IMAGE=${this.workstationImage}`, "-f", path.join(wsDir, "Dockerfile.desktop"), "-t", this.desktopWorkstationImage, wsDir], { timeoutMs: 1_800_000 }, dockerOk);
        this.timings.desktop_workstation_build_ms = r.ms;
      }
    }

    const t0 = Date.now();
    let cached = true;
    for (const { c, tag } of this.allContainers()) {
      const b = c.build;
      const has = await this.exists(tag);
      // 作業中のファイルから作るものは、毎回ビルドする（変わっていなければ Docker の控えで済む）
      if (!has || (b && !b.ref)) {
        cached = false;
        if (!b) {
          log(`イメージを取得: ${tag}`);
          await this.step(["pull", "-q", tag], { timeoutMs: 1_800_000 }, dockerOk);
        } else await this.build(b, tag, log);
      }
      await this.readImageVolumes(tag);
    }
    this.timings.app_images_cached = cached;
    this.timings.app_images_ms = Date.now() - t0;
  }

  private async build(b: BuildSpec, tag: string, log: (m: string) => void): Promise<void> {
    let context = b.context;
    if (b.ref) {
      // git の版から作るときは、その版のファイルだけを展開する
      context = path.join(this.root, ".cache", tag.replace(/^worldsim\//, "").replace(/[^A-Za-z0-9._-]+/g, "-"));
      // イメージが無いときは毎回取り出し直す（前の版の Dockerfile が取り出した分では足りないことがある）
      fs.rmSync(context, { recursive: true, force: true });
      fs.mkdirSync(context, { recursive: true });
      log(`git archive ${b.ref.slice(0, 12)} → ${context}`);
      await gitArchiveExtract(b.context, b.ref, context, b.paths ?? [], this.signal);
      if (b.stand_in) {
        const applied = applyStandIn(context, b.stand_in);
        fs.writeFileSync(path.join(context, "WORLDSIM_STAND_IN.json"), JSON.stringify({ stand_in: b.stand_in, applied }, null, 2));
        log(`AI の代役を当てた（${applied.length} 箇所）: ${context}`);
      }
    }
    const dockerfile = b.recipe ? path.join(this.root, "docker", `${b.recipe}.Dockerfile`) : path.resolve(context, b.dockerfile);
    log(`イメージをビルド: ${tag}`);
    const args = Object.entries(b.args).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]);
    await this.step(["build", "-f", dockerfile, ...args, ...(b.target ? ["--target", b.target] : []), "-t", tag, context], { timeoutMs: 1_800_000 }, dockerOk);
  }

  /** 始めの中身（共有フォルダーとアプリの seed）を置くか。分岐では控えの中身を使うので置かない。 */
  seedShared = true;

  /** アプリの seed を、作っただけ（起こしていない）のボリュームへ書く。 */
  private async seedApps(log: (m: string) => void = () => {}): Promise<void> {
    const seeds = Object.entries(this.apps).flatMap(([appId, app]) => (app.seed ?? []).map((s) => ({ appId, s })));
    if (!seeds.length) return;
    await this.create();
    const keys = [...new Set(seeds.map(({ appId, s }) => appVolumeKey(appId, s.volume)))];
    const args = [
      ...keys.flatMap((k) => ["-v", `${this.volumeName(k)}:/vol/${k}`]),
      ...seeds.flatMap(({ s }, i) => ["-v", `${toSlash(s.from)}:/seed/${i}:ro`]),
    ];
    const plan = seeds.map(({ appId, s }, i) => seedCopy(s, `/seed/${i}`, `/vol/${appVolumeKey(appId, s.volume)}`));
    log(`アプリの始めの中身を置く（${seeds.length} 件）`);
    // 中止されても終わりを待つ（docker run を外から終わらせると、コンテナだけが残る）
    await dockerOk(["run", "--rm", "--label", `com.docker.compose.project=${this.project}`, "--user", "0", "--network", "none", "--entrypoint", "node", ...args, this.workstationImage, "-e", SEED_SCRIPT, JSON.stringify(plan)], { timeoutMs: 600_000 });
  }

  /** いまの版のアプリを、compose に渡す形にする。 */
  private composeApps(): Record<string, ComposeApp> {
    return Object.fromEntries(
      Object.entries(this.apps).map(([id, app]) => {
        const raw = this.containersOf(id);
        const containers = Object.fromEntries(Object.entries(raw).map(([name, c]) => [name, coverImageVolumes(name, c, this.imageVolumes.get(this.tag(id, name, c)) ?? [])]));
        for (const c of Object.values(containers)) for (const m of c.volumes) if (m.type === "volume" && m.source !== "shared") this.usedVolumes.add(appVolumeKey(id, m.source));
        return [
          id,
          {
            web: app.web.container,
            containers,
            images: Object.fromEntries(Object.entries(raw).map(([name, c]) => [name, this.tag(id, name, c)])),
            ...(app.token && this.tokens[id] ? { token: { env: app.token.env, value: this.tokens[id] } } : {}),
          },
        ];
      }),
    );
  }

  /** 共有フォルダーの初期ファイルを seed フォルダーに書き、compose.yaml を書く。 */
  writeCompose(): void {
    const seedDir = path.join(this.outDir, "seed");
    fs.rmSync(seedDir, { recursive: true, force: true });
    fs.mkdirSync(seedDir, { recursive: true });
    for (const f of this.rw.resolved.shared_files) {
      const p = path.join(seedDir, f.path);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      if (f.content_base64 !== undefined) fs.writeFileSync(p, Buffer.from(f.content_base64, "base64"));
      else fs.writeFileSync(p, f.content ?? "");
    }
    this.writeComposeFile();
  }

  clockMs?: number;
  private readonly clockStarts = new Map<string, number>();

  /** date だけでは静的な本体を見落とす。稼働中の本体が実際に時計を読んだ記録も調べる。 */
  async checkClocks(names = [...Object.keys(this.appImages()), this.mailId]): Promise<string[]> {
    const failed: string[] = [];
    for (const name of names) {
      const result = await docker(["exec", this.container(name), "sh", "-ec", [
        "date +%s",
        "for f in /dev/shm/.world-clock-*; do",
        '  pid=${f##*-}',
        '  [ -f "$f" ] && [ ! -L "$f" ] && [ "$pid" != "$$" ] || continue',
        '  [ -r "/proc/$pid/comm" ] || continue',
        '  read -r comm < "/proc/$pid/comm" || continue',
        '  read -r stamp exe < "$f" || continue',
        '  if [ "$comm" = "$exe" ]; then echo "$stamp"; exit 0; fi',
        "done",
        "exit 1",
      ].join("\n")], { timeoutMs: 5000 });
      const [seconds, observed] = result.stdout.trim().split(/\s+/).map(Number);
      // 版の入れ替えで起動し直さなかったコンテナは、最初に読んだ時刻が前のまま。
      if (result.code !== 0 || seconds !== Math.floor(this.clockMs! / 1000) ||
          !Number.isFinite(observed) || (observed !== this.clockMs && observed !== this.clockStarts.get(name))) {
        failed.push(name);
      } else {
        this.clockStarts.set(name, observed);
      }
    }
    return failed;
  }

  async setClock(ms: number): Promise<void> {
    await Promise.all(Object.keys(this.rw.world.infrastructure.workstations).map(async (id, i) => {
      const r = await this.rpc(id).call("sys.clock", { ms, write: i === 0 });
      if (!r.ok) throw new Error(`${id} の時計を合わせられません: ${r.error?.message}`);
    }));
    this.clockMs = ms;
  }

  private writeComposeFile(): void {
    const seedDir = toSlash(path.join(this.outDir, "seed"));
    const { yaml } = generateCompose({ rw: this.rw, runId: this.runId, apps: this.composeApps(), workstationImage: this.workstationImage, desktopWorkstationImage: this.desktopWorkstationImage, seedDir, clockMs: this.clockMs, seedShared: this.seedShared });
    fs.writeFileSync(this.composeFile, yaml);
  }

  private compose(args: string[]): string[] {
    return ["compose", "-p", this.project, "-f", this.composeFile, ...args];
  }

  /** compose の名前付きボリュームの docker 上の名前（<project>_<key>）。 */
  volumeName = (key: string): string => `${this.project}_${key}`;

  /** コンテナ・ネットワーク・ボリュームを作るだけで起動しない（Checkpoint の中身をボリュームへ書いてから up する）。 */
  async create(): Promise<void> {
    const r = await this.step(this.compose(["create"]), { timeoutMs: 300_000 });
    if (r.code !== 0) throw new Error(`compose create が失敗: ${(r.stderr || r.stdout).slice(-1200)}`);
  }

  /** この project で動いているコンテナを固める（docker pause）。Checkpoint の取得の間だけ。返り値は固めたコンテナの id。 */
  async pauseAll(): Promise<string[]> {
    const ps = await dockerOk(["ps", "-q", "--filter", `label=com.docker.compose.project=${this.project}`, "--filter", "status=running"]);
    const ids = ps.stdout.split(/\s+/).filter(Boolean);
    if (ids.length) await dockerOk(["pause", ...ids]);
    return ids;
  }

  async unpauseAll(ids: string[]): Promise<void> {
    if (ids.length) await docker(["unpause", ...ids]);
  }

  private waitSeconds(): number {
    return Math.max(180, ...Object.values(this.apps).map((a) => a.web.ready?.timeout ?? 0));
  }

  private async composeUp(args: string[]): Promise<void> {
    const wait = this.waitSeconds();
    const r = await this.step(this.compose(["up", "-d", "--wait", "--wait-timeout", String(wait), ...args]), { timeoutMs: (wait + 120) * 1000 });
    if (r.code !== 0) throw new Error(`compose up が失敗: ${(r.stderr || r.stdout).slice(-1200)}${await this.appLogs()}`);
  }

  /** 立たないときに、どのコンテナが何を言っているかを添える。 */
  private async appLogs(): Promise<string> {
    let out = "";
    for (const svc of Object.keys(this.appImages())) out += `\n--- ${svc} のログ（末尾） ---\n${tail(await this.logs(svc, 30).catch(() => ""), 800)}`;
    return out.replace(/token=[A-Za-z0-9._~-]+/g, "token=***");
  }

  /** 始めの中身を置く → compose up → 全部が healthy → 各 Workstation の RPC が返る → トークンを取る → 画面が使える、までを測る。 */
  async up(log: (m: string) => void = () => {}): Promise<void> {
    const t0 = Date.now();
    if (this.seedShared) await this.seedApps(log);
    await this.composeUp([]);
    this.timings.compose_up_ms = Date.now() - t0;
    const t1 = Date.now();
    for (const id of Object.keys(this.rw.world.infrastructure.workstations)) {
      const c = this.rpc(id);
      const ready = await c.call("sys.ready", {}, 30_000);
      this.signal?.throwIfAborted();
      if (!ready.ok) throw new Error(`Workstation ${id} の RPC が返らない: ${ready.error?.message}`);
    }
    if (this.clockMs !== undefined) await this.setClock(this.clockMs);
    this.timings.workstations_ready_ms = Date.now() - t1;
    const t2 = Date.now();
    for (const id of Object.keys(this.apps)) await this.waitApp(id);
    this.timings.apps_ready_ms = Date.now() - t2;
    this.timings.up_to_ready_ms = Date.now() - t0;
  }

  /** 世界の中の端末から、アプリの URL を呼ぶ。 */
  private http(req: { url: string; method: string; headers?: Record<string, string>; body?: string }) {
    const ws = Object.keys(this.rw.world.infrastructure.workstations)[0];
    return this.rpc(ws).call<{ status: number; text: string }>("sys.http", { ...req, timeoutMs: 30_000 }, 45_000);
  }

  /** アプリが使える状態になるまで待つ（web.ready の条件を、端末のブラウザーで確かめる）。 */
  private async waitApp(appId: string): Promise<void> {
    const app = this.apps[appId];
    if (app.token) this.tokens[appId] = await this.fetchToken(appId, app.token.log);
    await this.checkScreen(appId, app.web.ready.path);
  }

  /** 人が使う画面（path）が開けるかを確かめる。web.ready と同じパスなら同じ条件、違えば 200 で開けること。 */
  async checkScreen(appId: string, p = this.apps[appId].web.path): Promise<void> {
    const { ready, path } = this.apps[appId].web;
    const expect = p === ready.path ? ready : { timeout: ready.timeout };
    const ws = this.rpc(Object.keys(this.rw.world.infrastructure.workstations)[0]);
    await waitScreen(ws, appId, this.appUrl(appId, p), expect, { httpOnly: p !== path, details: () => this.appLogs(), signal: this.signal });
  }

  /** 準備・権限の手を順に流す。失敗したらそこで止める。vars は {{…}} に入れる値。 */
  async runSteps(appId: string, steps: Step[], values: Record<string, string> = {}): Promise<StepResult[]> {
    const app = this.apps[appId];
    const vars: Record<string, string> = app.token ? { token: this.tokens[appId] ?? "", ...values } : values;
    const fill = (s: string, enc: (v: string) => string = (v) => v) => s.replace(/\{\{([^{}]*)\}\}/g, (m, k) => (k.trim() in vars ? enc(vars[k.trim()]) : m));
    const deep = (v: unknown): unknown => (typeof v === "string" ? fill(v) : Array.isArray(v) ? v.map(deep) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v);
    const out: StepResult[] = [];
    for (const s of steps) {
      this.signal?.throwIfAborted();
      let result: StepResult;
      if ("exec" in s) {
        const svc = appServiceName(appId, s.in ?? app.web.container, app.web.container);
        const argv = s.exec.map((a) => fill(a));
        const r = await exec("docker", ["exec", ...(s.user ? ["-u", s.user] : []), this.container(svc), ...argv], { timeoutMs: 300_000, signal: this.signal });
        result = { step: `${svc}: ${s.exec.join(" ")}`.slice(0, 200), ok: r.code === 0, detail: tail(r.code === 0 ? r.stdout : r.stderr || r.stdout) };
      } else {
        const h = s.http;
        const headers = Object.fromEntries(Object.entries(h.headers).map(([k, v]) => [k, fill(v)]));
        let body: string | undefined;
        if (h.json !== undefined) {
          body = JSON.stringify(deep(h.json));
          headers["content-type"] ??= "application/json";
        } else if (h.form) {
          body = new URLSearchParams(Object.entries(h.form).map(([k, v]) => [k, fill(v)])).toString();
          headers["content-type"] ??= "application/x-www-form-urlencoded";
        }
        const url = `http://${appId}:${app.web.port}${fill(h.path, encodeURIComponent)}`;
        const r = await this.http({ url, method: h.method, headers, body });
        const ok = r.ok && (h.expect ? h.expect.includes(r.result!.status) : r.result!.status < 400);
        result = { step: `${h.method} ${h.path}`, ok, detail: r.ok ? `HTTP ${r.result!.status} ${tail(r.result!.text, 300)}` : (r.error?.message ?? "届かない") };
      }
      if (app.token && vars.token) result.detail = result.detail.replaceAll(vars.token, "***");
      out.push(result);
      if (!result.ok) break;
    }
    return out;
  }

  /** 始める前の準備を流す（分岐では流さない。中身は控えに入っている）。 */
  async setup(log: (m: string) => void = () => {}): Promise<void> {
    const t0 = Date.now();
    for (const [appId, app] of Object.entries(this.apps)) {
      if (!app.setup.length) continue;
      log(`${appId} の準備を流す（${app.setup.length} 手）`);
      const failed = (await this.runSteps(appId, app.setup)).find((r) => !r.ok);
      if (failed) throw new Error(`${appId} の準備が失敗: ${failed.step}\n${failed.detail}`);
    }
    this.timings.setup_ms = Date.now() - t0;
  }

  /** 版を入れ替える。ボリュームは残り、ほかのアプリと端末は触らない（開いていた画面はそのまま）。 */
  async switchVersion(appId: string, version: string): Promise<{ from: string; to: string; ms: number; services: string[]; setup: StepResult[] }> {
    const t0 = Date.now();
    const from = this.appVersions[appId] ?? INITIAL_VERSION;
    this.containersOf(appId, version); // 無い版はここで誤りにする
    this.appVersions[appId] = version;
    this.writeComposeFile();
    const app = this.apps[appId];
    const services = Object.keys(this.containersOf(appId)).map((n) => appServiceName(appId, n, app.web.container));
    await this.composeUp(["--no-deps", "--remove-orphans", ...services]);
    await this.waitApp(appId);
    const steps = app.versions[version]?.setup ?? [];
    const setup = await this.runSteps(appId, steps);
    if (steps.length && setup.every((r) => r.ok)) await this.waitApp(appId);
    return { from, to: version, services, ms: Date.now() - t0, setup };
  }

  /** 裏で処理をしている最中かを、World の web.busy のコマンドで確かめる。 */
  async appBusy(appId: string): Promise<BusyState> {
    const { web } = this.apps[appId];
    const { command, container } = web.busy!;
    const r = await docker(["exec", this.container(appServiceName(appId, container, web.container)), ...command], { timeoutMs: 15_000, signal: this.signal });
    // 125〜127 は、コマンドを始められなかった番号
    return r.code === 0 ? "busy" : r.code === null || (r.code >= 125 && r.code <= 127) ? "broken" : "idle";
  }

  /** 人の手でない呼び出し（sys.*）の応答で届いた、端末の出来事。人の手の分は、呼んだ人物の側が記録する。 */
  onEvents?: (wsId: string, events: RpcEvent[]) => void;

  rpc(wsId: string): RpcClient {
    let c = this.rpcs.get(wsId);
    if (!c) {
      const agent = connectWorkstation(this.container(wsId));
      c = {
        close: () => agent.close(),
        call: async (op, args, timeoutMs) => {
          const r = await agent.call(op, args, timeoutMs);
          if (op.startsWith("sys.") && r.events.length) this.onEvents?.(wsId, r.events);
          return r;
        },
      };
      this.rpcs.set(wsId, c);
    }
    return c;
  }

  private async fetchToken(appId: string, pattern: string): Promise<string> {
    if (this.tokens[appId]) return this.tokens[appId];
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const r = await this.step(["logs", this.container(appId)]);
      const m = new RegExp(pattern).exec(r.stdout + r.stderr);
      if (m) return m[1];
      await sleep(500);
    }
    throw new Error(`${appId} の起動ログからトークンを取れない`);
  }

  /** 世界の中から見えるアプリの URL。 */
  appUrl(appId: string, p = this.apps[appId].web.path): string {
    const app = this.apps[appId];
    if (p.includes("{token}") && !this.tokens[appId]) throw new Error(`${appId} のトークンが未取得`);
    return `http://${appId}:${app.web.port}${p.replace("{token}", this.tokens[appId] ?? "")}`;
  }

  /** 世界の中から見える Pleiad の URL（トークン付き）。 */
  pleiadUrl(): string {
    return this.appUrl(this.pleiadId);
  }

  async closeRpcs(): Promise<void> {
    await Promise.all([...this.rpcs.values()].map((c) => c.close()));
    this.rpcs.clear();
  }

  async down(volumes: boolean): Promise<number> {
    await this.closeRpcs();
    const t0 = Date.now();
    await docker(this.compose(["down", ...(volumes ? ["-v"] : []), "--remove-orphans", "-t", "2"]), { timeoutMs: 180_000 });
    // 入れ替えた版が使わなくなったボリュームと、立ち上げの途中で止めたときの残りも消す
    if (volumes) await removeProject(this.project);
    return Date.now() - t0;
  }

  /** 初期状態へ戻す: down -v してから up と準備。 */
  async reset(): Promise<void> {
    const t0 = Date.now();
    this.timings.down_volumes_ms = await this.down(true);
    await this.up();
    await this.setup();
    this.timings.reset_total_ms = Date.now() - t0;
  }

  /** ネットワークが外に出られないことの確認（端末から外部へ試し、全部のネットワークが内部専用かを見る）。 */
  async verifyIsolation(): Promise<{ workstation_egress_blocked: boolean; networks_internal: boolean; published_ports: string }> {
    const ws = Object.keys(this.rw.world.infrastructure.workstations)[0];
    const probe = `fetch('http://1.1.1.1/',{signal:AbortSignal.timeout(4000)}).then(()=>process.exit(0),()=>process.exit(1))`;
    const a = await exec("docker", ["exec", this.container(ws), "node", "-e", probe], { timeoutMs: 20_000 });
    const nets = await docker(["network", "ls", "-q", "--filter", `label=com.docker.compose.project=${this.project}`]);
    const inner = await docker(["network", "inspect", "--format", "{{.Internal}}", ...nets.stdout.split(/\s+/).filter(Boolean)]);
    const ps = await docker(["ps", "--filter", `label=com.docker.compose.project=${this.project}`, "--format", "{{.Names}} {{.Ports}}"]);
    return { workstation_egress_blocked: a.code !== 0, networks_internal: inner.code === 0 && !inner.stdout.includes("false"), published_ports: ps.stdout.trim() };
  }

  async logs(svc: string, tail = 200): Promise<string> {
    const r = await docker(["logs", "--tail", String(tail), this.container(svc)]);
    return r.stdout + r.stderr;
  }
}

/** 版から取り出す。版に無いパスは飛ばす。全体は取り出さない指定ができる（リンクを含むフォルダーは Windows で展開に失敗する）。 */
function gitArchiveExtract(repo: string, commit: string, dir: string, wanted: string[], signal?: AbortSignal): Promise<void> {
  const top = spawnSync("git", ["-C", repo, "ls-tree", "--name-only", commit], { encoding: "utf8", windowsHide: true });
  if (top.status !== 0) return Promise.reject(new Error(`git ls-tree が失敗: ${top.stderr.slice(0, 400)}`));
  const present = new Set(top.stdout.split("\n"));
  const paths = wanted.filter((p) => present.has(p));
  return new Promise((resolve, reject) => {
    const g = spawn("git", ["-C", repo, "archive", "--format=tar", commit, ...paths], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, signal });
    // tar には展開先を引数で渡さない（Git Bash の GNU tar は Windows のパスを読めない）
    const t = spawn("tar", ["-x"], { cwd: dir, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, signal });
    let err = "";
    g.stderr.on("data", (d) => (err += d));
    t.stderr.on("data", (d) => (err += d));
    g.stdout.pipe(t.stdin);
    t.stdin.on("error", () => {}); // tar が先に落ちたときは、終了の番号で伝える
    let codes = 0;
    const fin = (name: string) => (code: number | null) => {
      if (code !== 0) return reject(new Error(`${name} が失敗 (code=${code}): ${err.slice(0, 400)}`));
      if (++codes === 2) resolve();
    };
    g.on("close", fin("git archive"));
    t.on("close", fin("tar"));
    g.on("error", reject);
    t.on("error", reject);
  });
}
