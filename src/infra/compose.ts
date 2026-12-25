// World の Infrastructure から docker-compose.yaml を生成する。Compose が状態の唯一の正。
//  - ネットワークは internal: true（外のインターネットに出られない）
//  - ports は一切書かない（制御は docker exec -i の標準入出力。ホストに開くポートは 0 個）
//  - 状態は名前付きボリュームだけ（down -v で初期状態に戻る）。ホストのフォルダーは読み取り専用だけ
//  - プロジェクト名は worldsim- で始める
import { stringify } from "yaml";
import type { ResolvedWorld } from "../load.ts";
import { workstationApps } from "../core/schema.ts";
import type { ContainerSpec } from "../parts/containers.ts";

/** 立てるアプリ 1 つ分（いまの版のコンテナと、そのイメージ）。 */
export interface ComposeApp {
  web: string;
  containers: Record<string, ContainerSpec>;
  images: Record<string, string>;
  /** 起動のたびに変わるトークンを固定する（分岐と版の入れ替えで、URL を元のまま使えるように）。 */
  token?: { env: string; value: string };
}

export interface ComposeInput {
  rw: ResolvedWorld;
  runId: string;
  apps: Record<string, ComposeApp>;
  workstationImage: string;
  /** desktop 型の Workstation に使うイメージ（無ければ browser 型と同じ）。 */
  desktopWorkstationImage?: string;
  /** 共有フォルダーの初期ファイルを置いたホストのフォルダー（絶対パス、/ 区切り）。 */
  seedDir: string;
  /** false なら共有ファイルを置かない（Checkpoint から戻した volume を初期ファイルで上書きしない）。 */
  seedShared?: boolean;
  clockMs?: number;
}

export const projectName = (runId: string): string => "worldsim-" + runId.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
export const containerName = (runId: string, svc: string): string => `${projectName(runId)}-${svc}`;
/** 画面のコンテナはサービスの id、ほかは「id-コンテナの名前」で立つ。 */
export const appServiceName = (appId: string, container: string, web: string): string => (container === web ? appId : `${appId}-${container}`);
/** アプリの名前付きボリュームは id を頭に付ける。"shared" だけは世界の共有フォルダー。 */
export const appVolumeKey = (appId: string, name: string): string => (name === "shared" ? "shared" : `${appId}-${name}`);

/**
 * 健康の確かめは、立ち上がりを待つためだけに使う。1 回ごとにプロセスを起こすので、流している間も続けると、
 * 並べた世界の数だけ CPU を使い続ける。立ち上がるまでは元の間隔で、立ち上がった後は 1 時間ごとにする。
 */
export function startupCheck(h: Record<string, unknown>): Record<string, unknown> {
  if (h.disable) return h;
  return { ...h, start_interval: h.start_interval ?? h.interval ?? "2s", start_period: "900s", interval: "1h" };
}

const slash = (p: string) => p.replace(/\\/g, "/");

/** compose は文字の中の $ をホストの環境変数に置き換えるので、書いたとおりに渡るようにする。 */
function escapeDollar(v: unknown): unknown {
  if (typeof v === "string") return v.replace(/\$/g, "$$$$");
  if (Array.isArray(v)) return v.map(escapeDollar);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, escapeDollar(x)]));
  return v;
}

export function generateCompose(input: ComposeInput): { project: string; compose: Record<string, any>; yaml: string } {
  const { rw, runId, apps } = input;
  const project = projectName(runId);
  const services = rw.world.infrastructure.services;
  const ws = rw.world.infrastructure.workstations;
  const mailId = Object.keys(services).find((k) => services[k].kind === "mailpit")!;

  const volumes: Record<string, object> = { "mailpit-data": {}, shared: {} };
  const clock = input.clockMs !== undefined;
  if (clock) volumes["world-clock"] = {};
  const networks: Record<string, object> = { world: { internal: true } };
  const svc: Record<string, any> = {};
  const webDepends: Record<string, { condition: string }> = {};
  const appNetworks: string[] = [];

  for (const [appId, app] of Object.entries(apps)) {
    const names = Object.keys(app.containers);
    // コンテナが複数あるアプリは、中のやり取り用のネットワークを持つ（中のコンテナの名前は、そこだけで通じる）
    const inner = names.length > 1 ? `app-${appId}` : null;
    if (inner) {
      networks[inner] = { internal: true };
      appNetworks.push(inner);
    }
    for (const [name, c] of Object.entries(app.containers)) {
      const isWeb = name === app.web;
      const service = appServiceName(appId, name, app.web);
      const mounts = c.volumes.map((m) => {
        if (m.type === "bind") return { type: "bind", source: slash(m.source), target: m.target, read_only: true };
        const key = appVolumeKey(appId, m.source);
        volumes[key] = {};
        return `${key}:${m.target}${m.read_only ? ":ro" : ""}`;
      });
      const usesShared = c.volumes.some((m) => m.type === "volume" && m.source === "shared");
      const depends_on = {
        ...(usesShared || clock ? { "shared-init": { condition: "service_completed_successfully" } } : {}),
        ...Object.fromEntries(Object.entries(c.depends_on).map(([d, v]) => [appServiceName(appId, d, app.web), v])),
      };
      const environment = { ...c.environment, ...(isWeb && app.token ? { [app.token.env]: app.token.value } : {}) };
      if (clock) {
        mounts.push("world-clock:/run/world-clock:ro");
        environment.LD_PRELOAD = ["/run/world-clock/clock.so", environment.LD_PRELOAD].filter(Boolean).join(":");
        environment.TZ ??= "Asia/Tokyo";
      }
      const { command, entrypoint, user, working_dir, tmpfs, shm_size, init, restart, mem_limit, healthcheck } = c;
      svc[service] = {
        image: app.images[name],
        pull_policy: "never",
        container_name: containerName(runId, service),
        ...Object.fromEntries(Object.entries({ command, entrypoint, user, working_dir, tmpfs, shm_size, init, restart, mem_limit }).filter(([, v]) => v !== undefined)),
        ...(Object.keys(environment).length ? { environment } : {}),
        ...(mounts.length ? { volumes: mounts } : {}),
        networks: inner ? { ...(isWeb ? { world: {} } : {}), [inner]: { aliases: [name] } } : ["world"],
        ...(healthcheck ? { healthcheck: startupCheck(healthcheck) } : {}),
        ...(Object.keys(depends_on).length ? { depends_on } : {}),
      };
      if (isWeb) webDepends[service] = { condition: healthcheck && !healthcheck.disable ? "service_healthy" : "service_started" };
    }
  }

  svc[mailId] = {
    image: "axllent/mailpit:latest",
    container_name: containerName(runId, mailId),
    // アプリが SMTP の認証を付けて送ってきても受ける（世界の中だけの受け口）
    environment: { ...(clock ? { MP_USE_MESSAGE_DATES: "1" } : {}), MP_DATABASE: "/data/mailpit.db", MP_MAX_MESSAGES: "5000", MP_SMTP_AUTH_ACCEPT_ANY: "1", MP_SMTP_AUTH_ALLOW_INSECURE: "1" },
    volumes: ["mailpit-data:/data"],
    // アプリの中のコンテナ（通知を出す裏の処理など）からもメールを送れる
    networks: ["world", ...appNetworks],
    healthcheck: startupCheck({ test: ["CMD", "/mailpit", "readyz"], interval: "1s", timeout: "3s", retries: 60 }),
  };

  const seedShared = input.seedShared !== false;
  svc["shared-init"] = {
    image: input.workstationImage,
    container_name: containerName(runId, "shared-init"),
    command: seedShared ? ["sh", "-c", "cp -a /seed/. /mnt/shared/"] : ["sh", "-c", "true"],
    volumes: seedShared ? ["shared:/mnt/shared", `${input.seedDir}:/seed:ro`] : ["shared:/mnt/shared"],
    network_mode: "none",
    restart: "no",
  };

  if (input.clockMs !== undefined) {
    const initial = Buffer.alloc(8);
    initial.writeBigInt64LE(BigInt(input.clockMs));
    const init = svc["shared-init"];
    init.user = "0";
    init.volumes.push("world-clock:/run/world-clock");
    init.command = ["sh", "-ec", [
      "cp /opt/ws/clock.so /run/world-clock/",
      `echo ${initial.toString("base64")} | base64 -d > /run/world-clock/ms`,
      "chown pwuser /run/world-clock/ms",
      ...(seedShared ? ["runuser -u pwuser -- cp -a /seed/. /mnt/shared/"] : []),
    ].join("\n")];
  }

  for (const [id, w] of Object.entries(ws)) {
    volumes[`home-${id}`] = {};
    const desktop = w.kind === "desktop" || workstationApps(w).includes("libreoffice");
    svc[id] = {
      image: desktop ? input.desktopWorkstationImage ?? input.workstationImage : input.workstationImage,
      container_name: containerName(runId, id),
      command: desktop ? ["/opt/ws/desktop-session.sh"] : ["sleep", "infinity"],
      init: true,
      shm_size: "1gb",
      environment: {
        WS_MAILPIT_URL: `http://${mailId}:8025`,
        WS_TARGET_HOSTS: Object.keys(apps).join(","),
        WS_TARGET_ORIGINS: Object.keys(apps).map((a) => `http://${a}:${rw.resolved.apps[a].web.port}`).join(","),
        WS_MAIL_ADDRESS: w.mail,
        ...(desktop ? { DISPLAY: ":99", WORLDSIM_DESKTOP: "1" } : {}),
      },
      volumes: [`home-${id}:/home/pwuser`, "shared:/mnt/shared", ...(clock ? ["world-clock:/run/world-clock"] : [])],
      networks: ["world"],
      depends_on: {
        "shared-init": { condition: "service_completed_successfully" },
        [mailId]: { condition: "service_healthy" },
        ...webDepends,
      },
    };
  }

  const compose = { name: project, networks, volumes, services: svc };
  return { project, compose, yaml: stringify(escapeDollar(compose)) };
}
