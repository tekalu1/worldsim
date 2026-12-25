import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ResolvedWorld } from "../load.ts";
import { containerName, generateCompose, projectName } from "./compose.ts";
import { docker, dockerOk, exec } from "./docker.ts";
import { connectWorkstation, type RpcClient } from "./rpc.ts";
import { applyStandIn, SETUP_FILE, standInHash, type AiStandIn } from "../standin.ts";
import { workstationApps } from "../core/schema.ts";
import type { PleiadService } from "../parts/pleiad.ts";

export function findRoot(from = process.cwd()): string {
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
  pleiad_build_ms: number | null;
  pleiad_build_cached: boolean;
  workstation_build_ms: number | null;
  workstation_build_cached: boolean;
  desktop_workstation_build_ms: number | null;
  desktop_workstation_build_cached: boolean;
  compose_up_ms: number | null;
  workstations_ready_ms: number | null;
  up_to_ready_ms: number | null;
  down_volumes_ms: number | null;
  reset_total_ms: number | null;
}

export class Infra {
  readonly project: string;
  readonly composeFile: string;
  readonly timings: Timings = {
    pleiad_build_ms: null,
    pleiad_build_cached: false,
    workstation_build_ms: null,
    workstation_build_cached: false,
    desktop_workstation_build_ms: null,
    desktop_workstation_build_cached: false,
    compose_up_ms: null,
    workstations_ready_ms: null,
    up_to_ready_ms: null,
    down_volumes_ms: null,
    reset_total_ms: null,
  };
  pleiadImage = "";
  workstationImage = "";
  desktopWorkstationImage = "";
  private outDir: string;
  private rpcs = new Map<string, RpcClient>();
  private pleiadToken: string | null = null;

  constructor(
    private rw: ResolvedWorld,
    readonly runId: string,
    outDir: string,
    private root = findRoot(),
  ) {
    this.outDir = path.resolve(outDir); // compose の bind mount は絶対パスが要る
    this.project = projectName(runId);
    this.composeFile = path.join(outDir, "compose.yaml");
  }

  private get services() {
    return this.rw.world.infrastructure.services;
  }
  get pleiadId(): string {
    return Object.keys(this.services).find((k) => this.services[k].kind === "pleiad")!;
  }
  get mailId(): string {
    return Object.keys(this.services).find((k) => this.services[k].kind === "mailpit")!;
  }
  get pleiadPort(): number {
    const s = this.services[this.pleiadId];
    return s.kind === "pleiad" ? (s as unknown as PleiadService).port : 7420;
  }
  get standIn(): AiStandIn | undefined {
    const s = this.services[this.pleiadId];
    return s.kind === "pleiad" ? (s as unknown as PleiadService).ai_stand_in : undefined;
  }
  /** Pleiad のトークン（世界の中の管理者の設定にだけ使う。記録には残さない）。 */
  get token(): string {
    if (!this.pleiadToken) throw new Error("Pleiad のトークンが未取得");
    return this.pleiadToken;
  }

  /** 管理者が前もって済ませた設定を、Pleiad の中から置く（条件 B など）。 */
  async pleiadConfig(input: { login: boolean; work_folder?: string; first_message?: string }): Promise<any> {
    const r = await exec("docker", ["exec", "-i", this.container(this.pleiadId), "node", `/app/${SETUP_FILE}`], {
      timeoutMs: 180_000,
      input: JSON.stringify({ ...input, token: this.token }),
    });
    if (r.code !== 0) throw new Error(`Pleiad の事前設定が失敗: ${(r.stderr || r.stdout).slice(-600)}`);
    return JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}");
  }
  container = (svc: string) => containerName(this.runId, svc);

  /** イメージの名前だけを決める（ビルドしない）。 */
  private imageNames(): { wsDir: string; short: string; siSuffix: string } {
    const wsDir = path.join(this.root, "workstation");
    const h = createHash("sha256");
    for (const f of ["Dockerfile", "package.json", "agent.mjs", "refs.mjs", "screen.mjs"]) h.update(fs.readFileSync(path.join(wsDir, f)));
    const baseTag = h.digest("hex").slice(0, 12);
    this.workstationImage = `worldsim/workstation:${baseTag}`;
    const dh = createHash("sha256").update(baseTag);
    for (const f of ["Dockerfile.desktop", "atspi_dump.py", "desktop-session.sh"]) {
      const fp = path.join(wsDir, f);
      if (fs.existsSync(fp)) dh.update(fs.readFileSync(fp));
    }
    this.desktopWorkstationImage = `worldsim/workstation-desktop:${dh.digest("hex").slice(0, 12)}`;
    const { repo, commit } = this.rw.resolved.pleiad;
    if (!commit) throw new Error(`Pleiad の ref を解決できない: ${repo} ${this.rw.resolved.pleiad.ref}`);
    const short = commit.slice(0, 12);
    const si = this.standIn;
    // Dockerfile を直したら作り直すように、中身のハッシュをタグに入れる。
    // 代役を当てる版は、差し替えの中身のハッシュもタグと展開先に入れる（素の版と混ざらない）
    const df = createHash("sha256").update(fs.readFileSync(path.join(this.root, "docker", "pleiad.Dockerfile"))).digest("hex").slice(0, 8);
    const siSuffix = si ? `-si${standInHash(si)}` : "";
    this.pleiadImage = `worldsim/pleiad:${short}-d${df}${siSuffix}`;
    return { wsDir, short, siSuffix };
  }

  hasDesktopWorkstation(): boolean {
    return Object.values(this.rw.world.infrastructure.workstations).some((w) => w.kind === "desktop" || workstationApps(w).includes("libreoffice"));
  }

  volumeKeys(): string[] {
    return ["pleiad-data", "mailpit-data", "shared", ...Object.keys(this.rw.world.infrastructure.workstations).map((id) => `home-${id}`)];
  }

  /** 別の Infra が用意したイメージを使う（並列の試行。ビルドを重ねない）。 */
  async useImages(): Promise<void> {
    this.imageNames();
    const need = [this.workstationImage, this.pleiadImage, ...(this.hasDesktopWorkstation() ? [this.desktopWorkstationImage] : [])];
    for (const img of need) {
      if ((await docker(["image", "inspect", img])).code !== 0) throw new Error(`イメージが無い: ${img}`);
    }
    this.timings.workstation_build_cached = true;
    this.timings.desktop_workstation_build_cached = true;
    this.timings.pleiad_build_cached = true;
  }

  /** イメージを用意する（Pleiad は版固定の git archive から、Workstation は内容ハッシュのタグで）。 */
  async prepareImages(log: (m: string) => void = () => {}): Promise<void> {
    // --- Workstation ---
    const { wsDir, short, siSuffix } = this.imageNames();
    if ((await docker(["image", "inspect", this.workstationImage])).code === 0) {
      this.timings.workstation_build_cached = true;
    } else {
      log(`Workstation イメージをビルド: ${this.workstationImage}`);
      const r = await dockerOk(["build", "-t", this.workstationImage, wsDir], { timeoutMs: 900_000 });
      this.timings.workstation_build_ms = r.ms;
    }
    if (this.hasDesktopWorkstation()) {
      if ((await docker(["image", "inspect", this.desktopWorkstationImage])).code === 0) {
        this.timings.desktop_workstation_build_cached = true;
      } else {
        log(`desktop Workstation イメージをビルド: ${this.desktopWorkstationImage}`);
        const r = await dockerOk(["build", "--build-arg", `BASE_IMAGE=${this.workstationImage}`, "-f", path.join(wsDir, "Dockerfile.desktop"), "-t", this.desktopWorkstationImage, wsDir], { timeoutMs: 1_800_000 });
        this.timings.desktop_workstation_build_ms = r.ms;
      }
    }

    // --- Pleiad（版固定） ---
    const { repo, commit } = this.rw.resolved.pleiad;
    const si = this.standIn;
    if ((await docker(["image", "inspect", this.pleiadImage])).code === 0) {
      this.timings.pleiad_build_cached = true;
      return;
    }
    const ctxDir = path.join(this.root, ".cache", `pleiad-${short}${siSuffix}`);
    const t0 = Date.now();
    // イメージが無いときは毎回取り出し直す（前の版の Dockerfile が取り出した分では足りないことがある）
    fs.rmSync(ctxDir, { recursive: true, force: true });
    fs.mkdirSync(ctxDir, { recursive: true });
    log(`git archive ${short} → ${ctxDir}`);
    await gitArchiveExtract(repo, commit!, ctxDir, PLEIAD_PATHS);
    if (si) {
      const applied = applyStandIn(ctxDir, si);
      fs.writeFileSync(path.join(ctxDir, "WORLDSIM_STAND_IN.json"), JSON.stringify({ stand_in: si, applied }, null, 2));
      log(`AI の代役を当てた（${applied.length} 箇所）: ${ctxDir}`);
    }
    log(`Pleiad イメージをビルド: ${this.pleiadImage}`);
    await dockerOk(["build", "-f", path.join(this.root, "docker", "pleiad.Dockerfile"), "-t", this.pleiadImage, ctxDir], { timeoutMs: 900_000 });
    this.timings.pleiad_build_ms = Date.now() - t0;
  }

  seedShared = true;
  /** Checkpoint から戻すとき、元の世界の Pleiad のトークンに固定する（compose の AGENT_HOST_TOKEN）。 */
  fixedPleiadToken: string | undefined = undefined;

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
    const { yaml } = generateCompose({ rw: this.rw, runId: this.runId, pleiadImage: this.pleiadImage, workstationImage: this.workstationImage, desktopWorkstationImage: this.desktopWorkstationImage, seedDir: toSlash(seedDir), seedShared: this.seedShared, pleiadToken: this.fixedPleiadToken });
    fs.writeFileSync(this.composeFile, yaml);
  }

  private compose(args: string[], timeoutMs = 300_000) {
    return docker(["compose", "-p", this.project, "-f", this.composeFile, ...args], { timeoutMs });
  }

  /** compose の名前付きボリュームの docker 上の名前（<project>_<key>）。 */
  volumeName = (key: string): string => `${this.project}_${key}`;

  /** コンテナ・ネットワーク・ボリュームを作るだけで起動しない（Checkpoint の中身をボリュームへ書いてから up する）。 */
  async create(): Promise<void> {
    const r = await this.compose(["create"]);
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

  /** compose up → 全部が healthy → 各 Workstation の RPC が返る → Pleiad のトークンが取れる、までを測る。 */
  async up(): Promise<void> {
    const t0 = Date.now();
    const r = await this.compose(["up", "-d", "--wait", "--wait-timeout", "180"]);
    this.timings.compose_up_ms = Date.now() - t0;
    if (r.code !== 0) throw new Error(`compose up が失敗: ${(r.stderr || r.stdout).slice(-1200)}`);
    const t1 = Date.now();
    for (const id of Object.keys(this.rw.world.infrastructure.workstations)) {
      const c = this.rpc(id);
      const ready = await c.call("sys.ready", {}, 30_000);
      if (!ready.ok) throw new Error(`Workstation ${id} の RPC が返らない: ${ready.error?.message}`);
    }
    this.timings.workstations_ready_ms = Date.now() - t1;
    this.pleiadToken = await this.fetchToken();
    this.timings.up_to_ready_ms = Date.now() - t0;
  }

  rpc(wsId: string): RpcClient {
    let c = this.rpcs.get(wsId);
    if (!c) {
      c = connectWorkstation(this.container(wsId));
      this.rpcs.set(wsId, c);
    }
    return c;
  }

  private async fetchToken(): Promise<string> {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const r = await docker(["logs", this.container(this.pleiadId)]);
      const m = /[?&]token=([A-Za-z0-9._~-]+)/.exec(r.stdout + r.stderr);
      if (m) return m[1];
      await new Promise((r2) => setTimeout(r2, 500));
    }
    throw new Error("Pleiad の起動ログからトークンを取れない");
  }

  /** 世界の中から見える Pleiad の URL（トークン付き）。 */
  pleiadUrl(): string {
    if (!this.pleiadToken) throw new Error("Pleiad のトークンが未取得");
    return `http://${this.pleiadId}:${this.pleiadPort}/?token=${this.pleiadToken}`;
  }

  async closeRpcs(): Promise<void> {
    await Promise.all([...this.rpcs.values()].map((c) => c.close()));
    this.rpcs.clear();
  }

  async down(volumes: boolean): Promise<number> {
    await this.closeRpcs();
    const t0 = Date.now();
    await this.compose(["down", ...(volumes ? ["-v"] : []), "--remove-orphans", "-t", "2"], 180_000);
    return Date.now() - t0;
  }

  /** 初期状態へ戻す: down -v してから up。 */
  async reset(): Promise<void> {
    const t0 = Date.now();
    this.timings.down_volumes_ms = await this.down(true);
    await this.up();
    this.timings.reset_total_ms = Date.now() - t0;
  }

  /** ネットワークが外に出られないことの確認（Workstation と Pleiad から外部へ）。 */
  async verifyIsolation(): Promise<{ workstation_egress_blocked: boolean; pleiad_egress_blocked: boolean; published_ports: string }> {
    const ws = Object.keys(this.rw.world.infrastructure.workstations)[0];
    const probe = `fetch('http://1.1.1.1/',{signal:AbortSignal.timeout(4000)}).then(()=>process.exit(0),()=>process.exit(1))`;
    const a = await exec("docker", ["exec", this.container(ws), "node", "-e", probe], { timeoutMs: 20_000 });
    const b = await exec("docker", ["exec", this.container(this.pleiadId), "node", "-e", probe], { timeoutMs: 20_000 });
    const ps = await docker(["ps", "--filter", `label=com.docker.compose.project=${this.project}`, "--format", "{{.Names}} {{.Ports}}"]);
    return { workstation_egress_blocked: a.code !== 0, pleiad_egress_blocked: b.code !== 0, published_ports: ps.stdout.trim() };
  }

  async logs(svc: string, tail = 200): Promise<string> {
    const r = await docker(["logs", "--tail", String(tail), this.container(svc)]);
    return r.stdout + r.stderr;
  }
}

/**
 * Pleiad のイメージに要るもの（実行する分と、画面のビルドに要る分）。版に無いものは飛ばす。
 * 全体は取り出さない（リンクを含むフォルダーがあり、Windows では展開に失敗する）。
 */
const PLEIAD_PATHS = ["package.json", "package-lock.json", "core", "web", "assets", "skills", "scripts", "vite.config.mjs"];

function gitArchiveExtract(repo: string, commit: string, dir: string, wanted: string[]): Promise<void> {
  const top = spawnSync("git", ["-C", repo, "ls-tree", "--name-only", commit], { encoding: "utf8", windowsHide: true });
  if (top.status !== 0) return Promise.reject(new Error(`git ls-tree が失敗: ${top.stderr.slice(0, 400)}`));
  const present = new Set(top.stdout.split("\n"));
  const paths = wanted.filter((p) => present.has(p));
  return new Promise((resolve, reject) => {
    const g = spawn("git", ["-C", repo, "archive", "--format=tar", commit, ...paths], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const t = spawn("tar", ["-x", "-C", dir], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let err = "";
    g.stderr.on("data", (d) => (err += d));
    t.stderr.on("data", (d) => (err += d));
    g.stdout.pipe(t.stdin);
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
