// コンテナで世界を立てる実行環境（core/environment.ts の実装）。
// Pleiad・Mailpit・共有フォルダー・端末をコンテナで起こし、AI の代役・途中の控え（checkpoint）・分岐の戻しを持つ。
import fs from "node:fs";
import path from "node:path";
import type { RunMeta } from "../core/analyze.ts";
import { SHARED_DIR, type Environment, type FireResult, type MailSummary, type OutgoingMail, type RunHandle, type WorkstationPort } from "../core/environment.ts";
import type { EngineNext, StopReason } from "../core/engine.ts";
import type { LlmProvider } from "../core/llm.ts";
import { worldTime, type ScenarioEvent } from "../core/schema.ts";
import { writeJson, type RecordStore } from "../core/store.ts";
import {
  captureCheckpoint,
  compareActorStates,
  compareEngine,
  compareObservations,
  observeVolumes,
  restoreVolumes,
  type CheckItem,
  type CheckpointManifest,
  type CheckpointPlan,
  type CheckpointState,
  type LoadedCheckpoint,
} from "../checkpoint.ts";
import type { ResolvedWorld } from "../load.ts";
import type { PleiadConfigAction } from "../parts/pleiad.ts";
import { AiRelay, cannedReply, relayPrompt, relaySystem, type RelayRequest } from "../standin.ts";
import { BusyClock } from "./busy-clock.ts";
import type { Infra, StepResult } from "./infra.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FALLBACK = "（応答を取得できませんでした。少し時間をおいて、もう一度送ってください）";

export interface DockerEnvironmentOptions {
  rw: ResolvedWorld;
  infra: Infra;
  /** 試行の記録の置き場（ディスク）。控えは outDir の下のフォルダーに書く。 */
  store: RecordStore;
  outDir: string;
  /** AI の代役の返事を作る AI。null なら決まった返事（canned）。 */
  relayLlm: LlmProvider | null;
  imagesReady?: boolean;
  /** 中止の合図。infra にも同じものを渡しておく。 */
  signal?: AbortSignal;
  /** true なら終わっても片付けない。 */
  keep?: boolean;
  checkpoints?: { plan: CheckpointPlan; stopWhenDone: boolean };
  /** 分岐元の控え。 */
  restore?: { cp: LoadedCheckpoint; state: CheckpointState; branch: Record<string, unknown> };
}

/** この環境が起こせる出来事（mail・file のほか）。 */
export const DOCKER_EVENT_KINDS: ReadonlySet<string> = new Set(["pleiad_config", "app_version", "permission_change"]);

export class DockerEnvironment implements Environment {
  readonly eventKinds = DOCKER_EVENT_KINDS;
  private relay: AiRelay | null = null;
  /** web.busy を書いたアプリがある世界だけ。 */
  private busyClock: BusyClock | null = null;
  private infraOk = false;
  private lastPressWall = 0;
  private downMs: number | null = null;
  private restoreInfo: Record<string, unknown> | null = null;
  /** 始めからあった共有フォルダーのファイルの中身（パス → sha256）。終わりに、上書きされたものを見分ける。 */
  private sharedStart: Record<string, string> = {};
  private readonly restoreChecks: CheckItem[] = [];
  private readonly taken: CheckpointManifest[] = [];
  private readonly ai = { requests: 0, calls: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0, llm_wall_ms: 0, errors: 0 };

  constructor(private readonly o: DockerEnvironmentOptions) {}

  private get rpc0() {
    return this.o.infra.rpc(Object.keys(this.o.rw.world.infrastructure.workstations)[0]);
  }

  facts(): Record<string, unknown> {
    const si = this.o.infra.standIn;
    return {
      ai_stand_in: si ? { mode: si.mode, label: si.label, model: si.mode === "relay" ? si.model : null } : null,
      ...(this.o.restore ? { branch: this.o.restore.branch } : {}),
    };
  }

  private midnight = 0;
  private worldNow = 0;
  private readonly unsynced = new Set<string>();

  async setTime(now: number): Promise<void> {
    // 合わせる前に起きていた通信などの出来事も、この応答で届く（前の時刻の事実として残す）
    await this.o.infra.setClock(this.midnight + now);
    this.worldNow = now;
    this.busyClock?.advanced(now);
  }

  private async checkClocks(run: RunHandle, names?: string[]): Promise<void> {
    const failed = await this.o.infra.checkClocks(names);
    for (const name of failed) this.unsynced.add(name);
    run.log.fact(run.now(), "clock_checked", { unsynced_clocks: failed });
    if (failed.length) run.say(`職場の時刻を確認できないコンテナ: ${failed.join("、")}`);
  }

  async start(run: RunHandle): Promise<void> {
    const { infra, restore } = this.o;
    if (restore) {
      // 親の世界のアプリの版とトークンで起こし、共有フォルダーは初期ファイルで上書きしない
      infra.seedShared = false;
      infra.tokens = { ...restore.cp.tokens };
      infra.appVersions = { ...restore.cp.manifest.app_versions };
    }
    if (!this.o.imagesReady) await infra.prepareImages((m) => run.say(`[infra] ${m}`));
    else await infra.useImages();
    this.midnight = worldTime(run.scenario.date!, 0);
    infra.clockMs = this.midnight + run.startMs;
    infra.writeCompose();
    if (restore) {
      // 作るだけ（起動しない）→ ボリュームへ控えの中身を書く → 書いた直後のボリュームを観測して、取った時と突き合わせる → 起動
      const cp = restore.cp;
      const t0 = Date.now();
      await infra.create();
      const rr = await restoreVolumes(infra, cp);
      const obs = await observeVolumes(infra);
      this.restoreChecks.push(...rr.integrity, ...compareObservations(cp.manifest.observed, obs.observation));
      for (const [svc, image] of Object.entries(infra.appImages())) {
        const was = cp.manifest.images.apps[svc];
        this.restoreChecks.push({ name: `アプリのイメージ: ${svc}`, ok: was === image, detail: was === image ? "取った時と同じ" : `違う（取った時 ${was} → 今 ${image}）` });
      }
      this.restoreInfo = { volumes_ms: rr.ms, observe_ms: obs.ms, bytes: rr.bytes, prepare_ms: Date.now() - t0 };
      run.say(`[restore ${run.runId}] ボリュームを戻した: ${rr.ms} ms・${rr.bytes} bytes・観測 ${obs.ms} ms`);
    }
    this.infraOk = true;
    // 立ち上げの間に中止されたら、端末の返事を待たない
    const hangUp = () => void infra.closeRpcs();
    this.o.signal?.addEventListener("abort", hangUp, { once: true });
    await infra.up((m) => run.say(`[infra ${run.runId}] ${m}`));
    await this.checkClocks(run);
    // 分岐では準備は流さない（中身は控えに入っている）
    if (!restore) await infra.setup((m) => run.say(`[infra ${run.runId}] ${m}`));
    // 準備を流した後に、人が使うアプリの画面が出ないなら、人物を動かさずに止める
    for (const [id, app] of Object.entries(infra.apps)) {
      if (app.web.path !== app.web.ready.path || (!restore && app.setup.length)) await infra.checkScreen(id);
    }
    this.o.signal?.throwIfAborted();
    this.o.signal?.removeEventListener("abort", hangUp);
    this.sharedStart = restore ? (restore.state.shared_start ?? {}) : Object.fromEntries((await this.sharedDigests()).map((f) => [f.path, f.sha256]));
    run.log.fact(run.startMs, "infra_ready", { ...infra.timings });
    run.say(`[infra ${run.runId}] ready: up→ready ${infra.timings.up_to_ready_ms} ms`);
  }

  serviceUrls(): Record<string, string> {
    const { infra } = this.o;
    return {
      ...Object.fromEntries(Object.keys(infra.apps).map((id) => [id, infra.appUrl(id)])),
      [infra.mailId]: `http://${infra.mailId}:8025`,
    };
  }

  workstation(id: string): WorkstationPort {
    return this.o.infra.rpc(id);
  }

  async deliverMail(m: OutgoingMail): Promise<{ ok: boolean; error?: string; id?: string }> {
    const r = await this.rpc0.call("sys.mail_inject", { from: m.from, from_name: m.from_name, to: m.to, subject: m.subject, body: m.body });
    return { ok: r.ok, error: r.error?.message, id: r.result?.id };
  }

  async fire(event: ScenarioEvent, run: RunHandle): Promise<FireResult> {
    const kind = (event.action as { kind: string }).kind;
    if (kind === "app_version") return this.switchVersion(event.action as any, run);
    if (kind === "permission_change") return this.changePermission(event.action as any);
    const a = event.action as unknown as PleiadConfigAction;
    let res: any;
    try {
      res = await this.o.infra.pleiadConfig({ login: a.login, work_folder: a.work_folder, first_message: a.first_message });
      // 事前設定の会話の返事が終わってから進む
      await this.relay?.settle();
    } catch (err) {
      this.o.signal?.throwIfAborted();
      res = { error: String((err as Error).message ?? err).slice(0, 400) };
    }
    const ok = !res.error && (res.steps ?? []).every((s: { ok: boolean }) => s.ok);
    return { ok, steps: res.steps, error: res.error };
  }

  /** 版の入れ替え。失敗しても世界は続ける（壊れた配備が起きた世界になる）。 */
  private async switchVersion(a: { service: string; ref: string }, run: RunHandle): Promise<FireResult> {
    const { infra } = this.o;
    try {
      const r = await infra.switchVersion(a.service, a.ref);
      await this.checkClocks(run, r.services);
      // Pleiad のコンテナが替わると、中で動かしていた AI の代役の中継も切れる
      if (a.service === infra.pleiadId && this.relay) {
        this.relay.stop();
        await this.startRelay(run);
      }
      return { ok: r.setup.every((s) => s.ok), service: a.service, from: r.from, to: r.to, ms: r.ms, ...(r.setup.length ? { steps: r.setup } : {}) };
    } catch (err) {
      this.o.signal?.throwIfAborted();
      return { ok: false, service: a.service, to: a.ref, error: String((err as Error).message ?? err).slice(0, 1200) };
    }
  }

  /** 権限の変更。World のアプリに書いた手を流す。本人には何も告げない。 */
  private async changePermission(a: { actor: string; service?: string; grant: string[]; revoke: string[] }): Promise<FireResult> {
    const { infra, rw } = this.o;
    const actor = rw.world.actors.find((x) => x.id === a.actor)!;
    const vars = { "actor.id": actor.id, "actor.name": actor.name, "actor.mail": rw.world.infrastructure.workstations[actor.workstation].mail };
    const steps: StepResult[] = [];
    for (const [op, names] of [["grant", a.grant], ["revoke", a.revoke]] as const) {
      for (const name of names) {
        const [appId, app] = Object.entries(infra.apps).find(([id, x]) => (!a.service || id === a.service) && x.permissions[name])!;
        steps.push(...(await infra.runSteps(appId, app.permissions[name][op], vars)));
        const failed = steps.find((s) => !s.ok);
        if (failed) return { ok: false, actor: a.actor, grant: a.grant, revoke: a.revoke, steps, error: `${op} ${name} が失敗: ${failed.detail}` };
      }
    }
    return { ok: true, actor: a.actor, grant: a.grant, revoke: a.revoke, steps };
  }

  async mails(): Promise<MailSummary[]> {
    return (await this.rpc0.call("sys.mail_query", { limit: 200 })).result?.messages ?? [];
  }

  async mailBody(id: string): Promise<string | undefined> {
    const r = await this.rpc0.call("mail.read", { id, max: Number.MAX_SAFE_INTEGER });
    return r.ok ? String(r.result.text ?? "") : undefined;
  }

  async files(dir: string): Promise<{ path: string; size: number }[]> {
    return (await this.rpc0.call("sys.files_list", { dir })).result?.files ?? [];
  }

  private async sharedDigests(): Promise<{ path: string; size: number; sha256: string }[]> {
    return (await this.rpc0.call("sys.files_list", { dir: SHARED_DIR, digest: true })).result?.files ?? [];
  }

  // ---- AI の代役（relay / canned） ----
  async attach(run: RunHandle): Promise<void> {
    this.worldNow = run.now();
    this.o.infra.onEvents = (wsId, events) => {
      const actor = this.o.rw.world.actors.find((a) => a.workstation === wsId)?.id;
      for (const { ts, type, ...rest } of events) run.log.fact(this.worldNow, type, { actor, browser_ts: ts, ...rest });
    };
    await this.startBusyClock(run);
    const si = this.o.infra.standIn;
    if (!si) return;
    await this.startRelay(run);
    run.log.fact(run.startMs, "ai_stand_in_ready", { mode: si.mode });
  }

  /** 裏で処理をするアプリ（web.busy）がある世界だけ、時計を本物の時間に合わせる仕組みを始める。 */
  private async startBusyClock(run: RunHandle): Promise<void> {
    const { infra, rw } = this.o;
    const apps = Object.fromEntries(Object.entries(infra.apps).flatMap(([id, a]) => (a.web.busy ? [[id, a.web.busy]] : [])));
    if (!Object.keys(apps).length) return;
    for (const [id, busy] of Object.entries(apps)) {
      if ((await infra.appBusy(id)) !== "broken") continue;
      this.o.signal?.throwIfAborted();
      throw new Error(`${id} の web.busy のコマンドを、コンテナ ${busy.container} の中で動かせない: ${busy.command.join(" ")}\n直し方: そのコンテナの中にあるコマンドを書く（処理中なら終了コード 0、そうでなければ 1）`);
    }
    for (const id of new Set(rw.world.actors.map((a) => a.workstation))) await infra.rpc(id).call("sys.watch_screen");
    this.busyClock = new BusyClock({
      apps,
      check: (id) => infra.appBusy(id),
      changed: async (id) => Boolean((await infra.rpc(id).call("sys.screen_changed", {}, 20_000)).result?.changed),
      run,
    });
  }

  private async startRelay(run: RunHandle): Promise<void> {
    const { infra } = this.o;
    const si = infra.standIn!;
    const ai = this.ai;
    this.relay = new AiRelay(infra.container(infra.pleiadId), async (req: RelayRequest) => {
      const at = run.now();
      ai.requests++;
      const reqFact = run.log.fact(at, "ai_request", { session: req.sessionId, cwd: req.cwd, chars: req.text.length, text_excerpt: req.text.slice(0, 300), history: req.history.length });
      let text: string;
      let wall = 0;
      let usage: Record<string, number> = {};
      if (!this.o.relayLlm) {
        text = cannedReply(si, req.text);
      } else if (run.counters.costUsd >= run.limits.max_cost_usd) {
        text = FALLBACK;
      } else {
        const r = await this.o.relayLlm.complete({ actorId: "ai-stand-in", system: relaySystem(si, req.cwd, run.scenario.date, at), prompt: relayPrompt(req), signal: this.o.signal });
        ai.calls++;
        ai.cost_usd += r.costUsd;
        ai.input_tokens += r.usage.inputTokens;
        ai.output_tokens += r.usage.outputTokens;
        ai.cache_creation_tokens += r.usage.cacheCreationTokens;
        ai.cache_read_tokens += r.usage.cacheReadTokens;
        ai.llm_wall_ms += r.wallMs;
        run.counters.costUsd += r.costUsd;
        wall = r.wallMs;
        usage = { input_tokens: r.usage.inputTokens, output_tokens: r.usage.outputTokens, cost_usd: r.costUsd, wall_ms: r.wallMs };
        if (r.error || !r.text.trim()) {
          ai.errors++;
          text = FALLBACK;
        } else text = r.text.trim();
      }
      // 返事が見えるまでの仮想の遅れ（LLM の実時間を 3〜60 秒に丸める）
      const latency = Math.min(Math.max(wall, 3000), 60_000);
      run.log.fact(at, "ai_reply", { request: reqFact.id, session: req.sessionId, chars: text.length, text_excerpt: text.slice(0, 300), virtual_latency_ms: latency, fallback: text === FALLBACK, ...usage });
      // 開いている Pleiad の画面が変わる。待っている人だけ起こす（終わった人・手の途中の人は起こさない）
      for (const a of run.actors) if (a.browserHost === infra.pleiadId) run.wake(a.id, at + latency, { onlyWaiting: true });
      return text;
    });
    await this.relay.start();
  }

  onBrowserAction(actorId: string): void {
    this.lastPressWall = Date.now();
    this.busyClock?.pressed(actorId);
  }

  /** アプリの裏の処理と AI の代役の返事を待つ。待ったら true（予定が変わったかもしれない）。時刻を渡さなければ、代役の返事だけを待つ。 */
  async settle(now?: number, next?: number): Promise<boolean> {
    const since = Date.now() - this.lastPressWall;
    // 押してから、依頼が中継に届くまで・アプリが通知のメールを出すまでの間
    if (since < 1000) await sleep(1000 - since);
    if (this.busyClock && now !== undefined && next !== undefined && (await this.busyClock.tick(now, next))) return true;
    if (!this.relay?.busy) return false;
    await this.relay.settle();
    await sleep(800); // 返事が画面に流れ終わるまで
    return true;
  }

  // ---- 控え（checkpoint） ----
  async atRest(run: RunHandle, now: number, next: EngineNext | null): Promise<StopReason | "again" | null> {
    const c = this.o.checkpoints;
    if (!c) return null;
    const due = c.plan.due(next);
    if (!due.length) return c.stopWhenDone && c.plan.done ? "checkpoint_done" : null;
    // AI の代役の返事の途中では取らない（返事が済んで予定が変わったら、見直してからもう一度来る）
    if (await this.settle()) return "again";
    const { infra, rw, outDir, restore } = this.o;
    const parent = restore ? restore.state.parent_counters : { llm_calls: 0, cost_usd: 0, steps: 0 };
    for (const spec of due) {
      const vt = c.plan.virtualTime(spec, now, next);
      const snap = run.snapshot();
      const m = await captureCheckpoint({
        infra,
        outDir,
        rootDir: process.cwd(),
        spec,
        vnow: vt,
        engine: snap.engine,
        actors: snap.actors,
        heard: snap.heard as any,
        baselineFiles: snap.baselineFiles,
        sharedStart: this.sharedStart,
        firedEvents: snap.firedEvents,
        pendingEvents: snap.pendingEvents,
        wsIds: Object.keys(rw.world.infrastructure.workstations),
        parent: { run_id: run.runId, trial: run.trial, world: run.world.name, scenario: run.scenario.name },
        counters: { llm_calls: parent.llm_calls + snap.counters.llm_calls, cost_usd: parent.cost_usd + snap.counters.cost_usd, steps: parent.steps + snap.counters.steps },
        resolvedWorldJson: JSON.stringify(rw, null, 2),
        scenarioJson: JSON.stringify(run.scenario, null, 2),
        tokens: infra.tokens,
      });
      c.plan.markTaken(spec.id);
      this.taken.push(m);
      run.log.fact(vt, "checkpoint_taken", { id: m.id, trigger: m.trigger, virtual_t: m.virtual_t, dir: `checkpoints/${m.id}`, sizes: m.sizes, timings: m.timings, mail_count: m.observed.mail_count, fired_events: m.fired_events.length });
      run.say(`[checkpoint ${run.runId}] ${m.id} @ ${m.virtual_t}: ${(m.sizes.total_bytes / 1024 / 1024).toFixed(1)} MB・世界を固めた ${m.timings.frozen_ms} ms・合計 ${m.timings.total_ms} ms`);
    }
    return c.stopWhenDone && c.plan.done ? "checkpoint_done" : null;
  }

  onFired(eventId: string): void {
    this.o.checkpoints?.plan.noteFired(eventId);
  }

  finishing(run: RunHandle, now: number): void {
    this.o.infra.onEvents = undefined;
    this.busyClock?.close();
    for (const s of this.o.checkpoints?.plan.untaken() ?? []) run.log.fact(now, "checkpoint_missed", { id: s.id, reason: "Run が終わるまでに条件に当たらなかった" });
  }

  // ---- 分岐の戻し ----
  async afterSetup(run: RunHandle): Promise<void> {
    if (!this.o.restore) return;
    const { cp, state } = this.o.restore;
    const { infra, rw } = this.o;
    const checks = this.restoreChecks;
    // 戻した世界が取った時と同じか: 起動後の画面の外の状態・Actor の記憶・エンジンの予定を突き合わせる（ボリュームは起動の前に済ませた）
    const tLive = Date.now();
    for (const [id, t] of Object.entries(cp.tokens)) checks.push({ name: `${id} のトークンが元のまま`, ok: infra.tokens[id] === t, detail: infra.tokens[id] === t ? "同じ（起動のときに固定）" : "違う" });
    const mq = await this.rpc0.call("sys.mail_query", { limit: 1 });
    const wantMail = cp.manifest.observed.mail_count;
    checks.push({ name: "起動後のメールの件数（Mailpit の API）", ok: mq.ok && Number(mq.result.total) === wantMail, detail: `${mq.ok ? mq.result.total : "取れない"} 通（取った時 ${wantMail} 通）` });
    const fl = await this.rpc0.call("sys.files_list", { dir: SHARED_DIR });
    const got = new Map(((fl.result?.files ?? []) as { path: string; size: number }[]).map((f) => [f.path, f.size]));
    const lost = cp.manifest.observed.shared.filter((f) => got.get(`${SHARED_DIR}${f.path}`) !== f.size).map((f) => f.path);
    checks.push({ name: "起動後の共有フォルダー（Workstation から見たファイルとサイズ）", ok: fl.ok && lost.length === 0, detail: lost.length ? `違う: ${lost.slice(0, 5).join(", ")}` : `${cp.manifest.observed.shared.length} 件が一致` });
    checks.push(...compareActorStates(cp.manifest.actor_digests, Object.fromEntries(run.actors.map((r) => [r.id, r.exportState()]))));
    checks.push(...compareEngine(cp.manifest.engine, run.snapshot().engine));
    // ブラウザー: cookie・localStorage を戻し、開いていたページを開き直す（画面の一覧 ref を今のものに揃える）
    for (const a of rw.world.actors) {
      const b = state.browsers[a.workstation];
      if (b?.open) await infra.rpc(a.workstation).call("sys.browser_restore", { storage_state: b.storage_state }, 60_000);
    }
    for (const rt of run.actors) {
      const r = await rt.rehydrateBrowser();
      if (r) checks.push({ name: `開いていたページを開き直した: ${rt.id}`, ok: r.ok, detail: r.url.replace(/token=[A-Za-z0-9._~-]+/g, "token=***") });
    }
    const failed = checks.filter((c) => !c.ok);
    const check = { ok: failed.length === 0, checked: checks.length, failed: failed.length, live_check_ms: Date.now() - tLive, restore: this.restoreInfo, checks };
    writeJson(this.o.store, "restore_check.json", check);
    this.restoreInfo = { ...this.restoreInfo, ok: check.ok, checked: check.checked, failed: check.failed };
    run.log.fact(run.startMs, "branch_restored", { checkpoint: cp.manifest.id, virtual_t: cp.manifest.virtual_t, ok: check.ok, checked: check.checked, failed: failed.map((c) => `${c.name}: ${c.detail}`), restore: this.restoreInfo });
    run.say(`[restore ${run.runId}] 戻した世界の突き合わせ: ${check.ok ? "全部一致" : `不一致 ${failed.length}`}（${check.checked} 項目）`);
    for (const c of failed) run.say(`[restore ${run.runId}]   不一致: ${c.name}: ${c.detail}`);
  }

  /** 共有フォルダーの新しいファイルと書き換えられたファイルの中身、全メールの控えを置き場に写す。 */
  async collect(_run: RunHandle, baseline: ReadonlySet<string>): Promise<void> {
    const { store, outDir } = this.o;
    try {
      const files = await this.sharedDigests();
      fs.mkdirSync(path.join(outDir, "outputs"), { recursive: true });
      const listing: { path: string; size: number; new: boolean; changed?: boolean }[] = [];
      for (const f of files) {
        const isNew = !baseline.has(f.path);
        const before = this.sharedStart[f.path];
        const changed = !isNew && before !== undefined && before !== f.sha256;
        listing.push({ path: f.path, size: f.size, new: isNew, ...(changed ? { changed } : {}) });
        if (!isNew && !changed) continue;
        const r = await this.rpc0.call("fs.read", { path: f.path, max: 20000 });
        if (r.ok && r.result.text !== undefined) store.write(`outputs/${path.posix.basename(f.path)}`, r.result.text);
      }
      writeJson(store, "shared_files.json", listing);
      const mails: unknown[] = [];
      for (const m of await this.mails()) {
        const r = await this.rpc0.call("mail.read", { id: m.id, max: 6000 });
        if (r.ok) mails.push(r.result);
      }
      writeJson(store, "mails.json", mails);
    } catch (e) {
      console.error("証跡の取り出しに失敗:", e);
    }
  }

  meta(): Partial<RunMeta> {
    const { infra, rw, restore, relayLlm } = this.o;
    const si = infra.standIn;
    return {
      app_commit: rw.resolved.pleiad.commit,
      app_image: infra.appImages()[infra.pleiadId] ?? Object.entries(infra.appImages()).map(([svc, image]) => `${svc}=${image}`).join(" "),
      ai_stand_in: si ? { mode: si.mode, label: si.label, model: relayLlm && si.mode === "relay" ? si.model : null, provider: relayLlm?.name ?? null, ...this.ai } : null,
      unsynced_clocks: [...this.unsynced],
      ...(this.busyClock?.gaveUp.size ? { busy_wait_limits: [...this.busyClock.gaveUp] } : {}),
      infra: { ...infra.timings, teardown_ms: this.downMs },
      branch: restore ? ({ ...restore.branch, restore: this.restoreInfo } as any) : null,
      checkpoints: this.taken.map((m) => ({
        id: m.id,
        trigger: m.trigger,
        virtual_t: m.virtual_t,
        virtual_t_ms: m.virtual_t_ms,
        dir: `checkpoints/${m.id}`,
        sizes: m.sizes,
        timings: m.timings,
        mail_count: m.observed.mail_count,
        fired_events: [...m.fired_events],
        pending_events: [...m.pending_events],
      })),
    };
  }

  async stop(): Promise<void> {
    const { infra, store, keep, relayLlm } = this.o;
    this.relay?.stop();
    if (this.infraOk) {
      for (const svc of Object.keys(infra.appImages())) {
        try {
          store.write(`${svc}.log`, (await infra.logs(svc, 400)).replace(/token=[A-Za-z0-9._~-]+/g, "token=***"));
        } catch {}
      }
    }
    if (!keep) {
      const t0 = Date.now();
      await infra.down(true).catch(() => {});
      this.downMs = Date.now() - t0;
    }
    relayLlm?.dispose?.();
  }
}
