// World の Infrastructure から docker-compose.yaml を生成する。Compose が状態の唯一の正。
//  - ネットワークは internal: true（外のインターネットに出られない）
//  - ports は一切書かない（制御は docker exec -i の標準入出力。ホストに開くポートは 0 個）
//  - 状態は名前付きボリュームだけ（down -v で初期状態に戻る）
//  - プロジェクト名は worldsim- で始める
import { stringify } from "yaml";
import type { ResolvedWorld } from "../load.ts";
import { workstationApps } from "../core/schema.ts";
import type { PleiadService } from "../parts/pleiad.ts";

export interface ComposeInput {
  rw: ResolvedWorld;
  runId: string;
  pleiadImage: string;
  workstationImage: string;
  /** desktop 型の Workstation に使うイメージ（無ければ browser 型と同じ）。 */
  desktopWorkstationImage?: string;
  /** 共有フォルダーの初期ファイルを置いたホストのフォルダー（絶対パス、/ 区切り）。 */
  seedDir: string;
  /** false なら shared-init は何もしない（Checkpoint から戻した volume を初期ファイルで上書きしない）。 */
  seedShared?: boolean;
  /** 指定すると Pleiad のトークンをこの値に固定する（AGENT_HOST_TOKEN。Checkpoint から戻した世界で、メールの URL・cookie を元のまま使えるように）。 */
  pleiadToken?: string;
}

export const projectName = (runId: string): string => "worldsim-" + runId.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
export const containerName = (runId: string, svc: string): string => `${projectName(runId)}-${svc}`;

export function generateCompose(input: ComposeInput): { project: string; compose: Record<string, any>; yaml: string } {
  const { rw, runId } = input;
  const project = projectName(runId);
  const services = rw.world.infrastructure.services;
  const ws = rw.world.infrastructure.workstations;
  const pleiadId = Object.keys(services).find((k) => services[k].kind === "pleiad")!;
  const mailId = Object.keys(services).find((k) => services[k].kind === "mailpit")!;
  const pleiad = services[pleiadId] as unknown as PleiadService;
  const webApps = Object.entries(rw.resolved.web_apps ?? {});
  const targetHosts = [pleiadId, ...webApps.map(([id]) => id)];
  const slash = (p: string) => p.replace(/\\/g, "/");

  const volumes: Record<string, object> = { "pleiad-data": {}, "mailpit-data": {}, shared: {} };
  const svc: Record<string, any> = {};

  svc[pleiadId] = {
    image: input.pleiadImage,
    container_name: containerName(runId, pleiadId),
    environment: {
      AGENT_HOST_BACKENDS: "fake",
      AGENT_HOST_LOCALE: "ja",
      AGENT_HOST_DATA: "/data",
      AGENT_HOST_PORT: String(pleiad.port),
      AGENT_HOST_BIND: "0.0.0.0", // 内部ネットワークの中だけで待ち受ける
      AGENT_HOST_WORKTREES: "off",
      AGENT_HOST_ANTHROPIC_API: "off",
      AGENT_HOST_ROUTING_USAGE: "off",
      NODE_ENV: "production",
      ...(input.pleiadToken ? { AGENT_HOST_TOKEN: input.pleiadToken } : {}),
      ...pleiad.env,
    },
    volumes: ["pleiad-data:/data"],
    networks: ["world"],
    healthcheck: {
      test: ["CMD", "node", "-e", `fetch('http://127.0.0.1:${pleiad.port}/').then(()=>process.exit(0),()=>process.exit(1))`],
      interval: "1s",
      timeout: "3s",
      retries: 60,
      start_period: "1s",
    },
  };

  svc[mailId] = {
    image: "axllent/mailpit:latest",
    container_name: containerName(runId, mailId),
    environment: { MP_DATABASE: "/data/mailpit.db", MP_MAX_MESSAGES: "5000" },
    volumes: ["mailpit-data:/data"],
    networks: ["world"],
    healthcheck: { test: ["CMD", "/mailpit", "readyz"], interval: "1s", timeout: "3s", retries: 60, start_period: "1s" },
  };

  for (const [appId, app] of webApps) {
    svc[appId] = {
      image: input.workstationImage,
      container_name: containerName(runId, appId),
      command: ["node", "/opt/control-app/server.js"],
      environment: { PORT: String(app.port) },
      volumes: [`${slash(app.path)}:/opt/control-app:ro`, "shared:/mnt/shared"],
      networks: ["world"],
      healthcheck: {
        test: ["CMD", "node", "-e", `fetch('http://127.0.0.1:${app.port}/').then(()=>process.exit(0),()=>process.exit(1))`],
        interval: "1s",
        timeout: "3s",
        retries: 60,
        start_period: "1s",
      },
      depends_on: {
        "shared-init": { condition: "service_completed_successfully" },
      },
    };
  }

  const seedShared = input.seedShared !== false;
  svc["shared-init"] = {
    image: input.workstationImage,
    container_name: containerName(runId, "shared-init"),
    command: seedShared ? ["sh", "-c", "cp -a /seed/. /mnt/shared/"] : ["sh", "-c", "true"],
    volumes: seedShared ? ["shared:/mnt/shared", `${input.seedDir}:/seed:ro`] : ["shared:/mnt/shared"],
    network_mode: "none",
    restart: "no",
  };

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
        WS_TARGET_HOSTS: targetHosts.join(","),
        WS_MAIL_ADDRESS: w.mail,
        ...(desktop ? { DISPLAY: ":99", WORLDSIM_DESKTOP: "1" } : {}),
      },
      volumes: [`home-${id}:/home/pwuser`, "shared:/mnt/shared"],
      networks: ["world"],
      depends_on: {
        "shared-init": { condition: "service_completed_successfully" },
        [pleiadId]: { condition: "service_healthy" },
        [mailId]: { condition: "service_healthy" },
        ...Object.fromEntries(webApps.map(([appId]) => [appId, { condition: "service_healthy" }])),
      },
    };
  }

  const compose = {
    name: project,
    networks: { world: { internal: true } },
    volumes,
    services: svc,
  };
  return { project, compose, yaml: stringify(compose) };
}
