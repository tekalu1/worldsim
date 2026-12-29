// 裏で処理をするアプリ（World の web.busy）を使う世界の、時計の進め方。
//
// 世界の時計は、人が待つと次の予定まで一度に進む。アプリの裏の処理は本物の時間でしか進まないので、そのままでは
// 5 分待っても処理は 1 秒しか進まない。処理中の間だけ、時計を本物の時間に合わせて少しずつ進める。
// 待っている人は、開いているそのアプリの画面で押せる物か見出しが変わったら起こす。続けて起こす間は 30 秒・1 分・2 分・4 分と
// 空ける（見ている人も、変わるたびに手を止めはしない）。処理が終わったら必ず起こす。
// 処理中でなければ、いつもと同じに進める。
import type { RunHandle } from "../core/environment.ts";
import type { BusySpec } from "../parts/app.ts";

/** 処理中か。"broken" は、確かめのコマンドを動かせない（書き間違い・コンテナが落ちている）。 */
export type BusyState = "busy" | "idle" | "broken";

export interface BusyClockOptions {
  /** web.busy を書いたアプリ（サービスの id ごと）。 */
  apps: Record<string, BusySpec>;
  check(appId: string): Promise<BusyState>;
  /** その端末の画面が、本人が最後に見たときから変わったか（見せずに確かめる）。 */
  changed(workstationId: string): Promise<boolean>;
  run: Pick<RunHandle, "actors" | "world" | "log" | "isWaiting" | "wake" | "passTo" | "say" | "now">;
  /** 試験で差し替える、本物の時計。 */
  wall?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const POLL_MS = 2000;
/** 変わり始めた画面が描き終わるまで。 */
const DRAW_MS = 1000;
/** 処理が終わってから、それが画面に出るまで待つ長さ。 */
const FINISH_MS = 5000;

/** 1 続きの処理の、ここまでの待ち。 */
interface Stretch {
  /** 待ち始めた世界の時刻。 */
  began: number;
  /** 待った本物の時間。 */
  waited: number;
  /** 上限まで待った。終わるまで、もう待たない。 */
  over: boolean;
}

export class BusyClock {
  private readonly wall: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  /** 世界の時刻と本物の時刻を合わせた所。処理中の間は、ここから同じ速さで進める。 */
  private anchor: { world: number; wall: number };
  private passing = false;
  private readonly running = new Map<string, Stretch>();
  private readonly broken = new Set<string>();
  /** 上限まで待っても終わらなかったアプリ（run_meta に残す）。 */
  readonly gaveUp = new Set<string>();
  /** 操作した後か、手の途中に処理が終わって、まだ変化を確かめていない人。 */
  private readonly unchecked = new Set<string>();
  /** 続けて起こした回数と、最後に起こした世界の時刻。 */
  private readonly wakes = new Map<string, { count: number; at: number }>();

  constructor(private readonly o: BusyClockOptions) {
    this.wall = o.wall ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.anchor = { world: o.run.now(), wall: this.wall() };
  }

  /** 世界の時計が進んだ。自分で進めている間は合わせ直さない（確かめにかかった時間も、進んだ分に入れるため）。 */
  advanced(now: number): void {
    if (!this.passing) this.anchor = { world: now, wall: this.wall() };
  }

  /** 人が画面を操作した。ここから先の本物の時間だけを、進んだ分に数える。 */
  pressed(actorId: string): void {
    this.anchor = { world: this.o.run.now(), wall: this.wall() };
    this.wakes.delete(actorId);
    this.unchecked.add(actorId);
  }

  /** 時計を now から next へ進める前に呼ぶ。少し進めたか、誰かを起こしたら true（予定を見直して、もう一度呼ばれる）。 */
  async tick(now: number, next: number): Promise<boolean> {
    if (!Number.isFinite(next) || next <= now) return false;
    const t0 = this.wall();
    const waitFor: string[] = [];
    const finished: string[] = [];
    for (const app of Object.keys(this.o.apps)) {
      const state = await this.look(app, now);
      if (state === "busy") {
        if (!this.running.has(app)) this.running.set(app, { began: now, waited: 0, over: false });
        if (!this.running.get(app)!.over) waitFor.push(app);
      } else if (this.running.has(app)) finished.push(app);
    }
    if (finished.length) return this.finish(finished, next);
    if (!waitFor.length) return this.showLate(now);

    const at = this.nowOnWall(now, next);
    await this.pass(at);
    if (at < next && !(await this.wakeChanged(waitFor, next))) await this.sleep(Math.min(POLL_MS, next - at));
    for (const app of waitFor) {
      const s = this.running.get(app)!;
      s.waited += this.wall() - t0;
      const { timeout } = this.o.apps[app];
      if (s.waited < timeout * 1000) continue;
      s.over = true;
      this.gaveUp.add(app);
      this.o.run.log.fact(this.o.run.now(), "busy_wait_limit", { service: app, began: s.began, real_ms: s.waited, timeout });
      this.o.run.say(`${app} の処理が ${timeout} 秒待っても終わらないので、待たずに時計を進めます（World の web.busy.timeout）`);
    }
    return true;
  }

  /** Run が終わる。まだ終わっていない処理の分を記録に残す。 */
  close(): void {
    for (const app of this.running.keys()) this.record(app, "run_end");
  }

  private record(app: string, ended: "done" | "check_failed" | "run_end"): void {
    const s = this.running.get(app)!;
    this.running.delete(app);
    if (s.waited) this.o.run.log.fact(this.o.run.now(), "busy_wait", { service: app, began: s.began, real_ms: s.waited, ended });
  }

  /** 確かめのコマンドを動かせないときは、処理中でないとして進め、1 続きに 1 回だけ記録に残す。 */
  private async look(app: string, now: number): Promise<BusyState> {
    const state = await this.o.check(app);
    if (state !== "broken") this.broken.delete(app);
    else if (!this.broken.has(app)) {
      this.broken.add(app);
      this.o.run.log.fact(now, "busy_check_failed", { service: app });
      this.o.run.say(`${app} が処理中かを確かめるコマンド（World の web.busy）を動かせません`);
    }
    return state;
  }

  /** 本物の時間に合わせると、いま世界は何時か。 */
  private nowOnWall(now: number, next: number): number {
    return Math.min(next, Math.max(now, this.anchor.world + this.wall() - this.anchor.wall));
  }

  private async pass(at: number): Promise<void> {
    this.passing = true;
    try {
      await this.o.run.passTo(at);
    } finally {
      this.passing = false;
    }
  }

  /** そのアプリの画面を開いている人。 */
  private viewers(apps: string[]) {
    return this.o.run.actors.filter((a) => a.browserHost !== null && apps.includes(a.browserHost));
  }

  private changed(actorId: string): Promise<boolean> {
    return this.o.changed(this.o.run.world.actors.find((a) => a.id === actorId)!.workstation);
  }

  private async changedOf(ids: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const id of ids) if (await this.changed(id)) out.push(id);
    return out;
  }

  /** 処理中の画面が変わった人を起こす。 */
  private async wakeChanged(apps: string[], next: number): Promise<boolean> {
    const now = this.o.run.now();
    const ready = this.viewers(apps).map((a) => a.id).filter((id) => {
      const w = this.wakes.get(id);
      return this.o.run.isWaiting(id) && (!w || now - w.at >= Math.min(240, 15 * 2 ** w.count) * 1000);
    });
    const ids = await this.changedOf(ready);
    if (!ids.length) return false;
    await this.sleep(DRAW_MS);
    await this.pass(this.nowOnWall(now, next));
    const at = this.o.run.now();
    for (const id of ids) {
      this.wakes.set(id, { count: (this.wakes.get(id)?.count ?? 0) + 1, at });
      this.unchecked.delete(id);
      this.o.run.wake(id, at, { onlyWaiting: true });
    }
    return true;
  }

  /** 処理が終わった。終わったことが画面に出るのを少し待ってから、待っている人を起こす。 */
  private async finish(apps: string[], next: number): Promise<boolean> {
    const t0 = this.wall();
    // 上限を越えた処理は時計を飛ばした後なので、本物の時間には合わせ直さない
    const inStep = apps.some((a) => !this.running.get(a)!.over);
    const viewers = this.viewers(apps).map((a) => a.id);
    const waiting = viewers.filter((id) => this.o.run.isWaiting(id));
    while (waiting.length && this.wall() - t0 < FINISH_MS) {
      const drawn = (await this.changedOf(waiting)).length === waiting.length;
      await this.sleep(DRAW_MS);
      if (drawn) break;
    }
    if (inStep) await this.pass(this.nowOnWall(this.o.run.now(), next));
    for (const app of apps) {
      const s = this.running.get(app)!;
      if (!s.over) s.waited += this.wall() - t0;
      this.record(app, this.broken.has(app) ? "check_failed" : "done");
    }
    for (const id of viewers) {
      this.wakes.delete(id);
      if (!waiting.includes(id)) this.unchecked.add(id);
      else {
        this.unchecked.delete(id);
        this.o.run.wake(id, this.o.run.now(), { onlyWaiting: true });
      }
    }
    return true;
  }

  /** 操作してから待つまでの間に終わった、短い処理の変化を見せる。 */
  private async showLate(now: number): Promise<boolean> {
    const ids = this.viewers(Object.keys(this.o.apps)).map((a) => a.id).filter((id) => this.unchecked.has(id) && this.o.run.isWaiting(id));
    for (const id of ids) this.unchecked.delete(id);
    const changed = await this.changedOf(ids);
    for (const id of changed) this.o.run.wake(id, now, { onlyWaiting: true });
    return changed.length > 0;
  }
}
