// 薄い離散イベントループ。優先度キュー 1 つ。
// 仮想時計は「次に動く Actor の next_available_at」と「Scenario の at のイベント」の早いほうへ飛ぶ。
// LLM の待ち時間は仮想時間に入れない（Actor の 1 手が返す logical duration だけが時間を進める）。

export interface Heap<T> {
  push(item: T): void;
  pop(): T | undefined;
  peek(): T | undefined;
  readonly size: number;
  /** 中身の写し（順序は保証しない。Checkpoint が未発火のイベントを数えるのに使う）。 */
  toArray(): T[];
}

export function createHeap<T>(less: (a: T, b: T) => boolean): Heap<T> {
  const a: T[] = [];
  const swap = (i: number, j: number) => {
    const t = a[i];
    a[i] = a[j];
    a[j] = t;
  };
  return {
    get size() {
      return a.length;
    },
    peek: () => a[0],
    toArray: () => a.slice(),
    push(item) {
      a.push(item);
      let i = a.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!less(a[i], a[p])) break;
        swap(i, p);
        i = p;
      }
    },
    pop() {
      if (!a.length) return undefined;
      const top = a[0];
      const last = a.pop() as T;
      if (a.length) {
        a[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1;
          const r = l + 1;
          let m = i;
          if (l < a.length && less(a[l], a[m])) m = l;
          if (r < a.length && less(a[r], a[m])) m = r;
          if (m === i) break;
          swap(i, m);
          i = m;
        }
      }
      return top;
    },
  };
}

export interface TurnResult {
  /** この手が仮想時間で何ミリ秒かかったか（次に動けるまでの待ち）。 */
  durationMs: number;
  /** true なら、起こされるまで動かない（やることが無くなった）。 */
  idle?: boolean;
  /** 待ちの手。途中で起こされたら早く目覚める。 */
  interruptible?: boolean;
  /** 手の途中。durationMs の後の番で、その手を終える。 */
  acting?: boolean;
}

export interface EngineActor {
  id: string;
  takeTurn(now: number): Promise<TurnResult>;
}

export interface EngineEvent {
  id: string;
  at: number;
  fire(now: number): Promise<void>;
}

export type StopReason = "stop_time" | "stop_condition" | "quiescent" | "checkpoint_done" | `limit:${string}` | "aborted";

export interface EngineHooks {
  /** 時刻が進んだ後、出来事や操作の前に環境の時計を合わせる。 */
  onAdvance?(now: number): Promise<void>;
  beforeTurn?(): Promise<void>;
  /** Actor の 1 手のあと（仮想時刻 now）。条件で起きるイベントの発火と停止判定に使う。 */
  afterTurn?(now: number, actorId: string): Promise<{ fire?: EngineEvent[]; stop?: StopReason | null } | void>;
  /** 出来事を 1 つ起こしたあと。条件で起きるイベントは、誰の手も無くても（全員が欠勤していても）ここで発火できる。 */
  afterEvent?(now: number): Promise<{ fire?: EngineEvent[] } | void>;
  /** 各反復の頭で呼ぶ。limit 超過など、外から止める理由。 */
  shouldStop?(now: number): StopReason | null;
  /**
   * 仮想時計を now から先へ進める前に呼ぶ。世界の外で走っているもの（AI の代役の返事など）が終わるのを待ち、
   * 待った結果で予定が変わった（誰かを起こした）か、待つ間に passTo で時計を進めたなら true を返す。エンジンは予定を見直してから進む。
   * nextAt は時計が次に飛ぶ先（終わりの時刻を越えない）。予定が無ければ Infinity。
   */
  beforeAdvance?(now: number, nextAt: number): Promise<boolean>;
  /**
   * 予定の先頭が決まった、世界が静止している瞬間（手の途中の Actor も、発火の最中のイベントも無い）。Checkpoint を取る場所。
   * 返した StopReason でそこで止める。"again" なら予定を見直してからもう一度ここへ来る（待っている間に予定が変わったとき）。
   */
  atRest?(now: number, next: EngineNext | null): Promise<StopReason | "again" | null | void>;
}

type Item = { at: number; order: number; seq: number; kind: "event" | "actor"; id: string; version: number };

/** Checkpoint に残すエンジンの状態。仮想時計・各 Actor の次に動ける時刻と待ちの種類・キューに残った未発火のイベント。 */
/** 次に動く予定。 */
export interface EngineNext {
  at: number;
  kind: "event" | "actor";
  id: string;
}

export interface EngineSnapshot {
  now: number;
  /** acting・booked は、手の途中の人と、その手の後に一緒の仕事が決まっている人（終わる時刻）だけに付く。 */
  actors: Record<string, { next_at: number | null; idle: boolean; interruptible: boolean; acting?: true; booked?: number }>;
  events: { id: string; at: number }[];
  /** 次に動く予定の Actor を、動く順（時刻・同時刻なら積んだ順）に並べたもの。idle の Actor は含まない。 */
  actor_order: string[];
}

/** 戻すときに Actor へ渡す、Checkpoint 時点の待ちの状態。 */
export interface ActorRestore {
  idle: boolean;
  interruptible: boolean;
  acting?: boolean;
  booked?: number;
}

export class Engine {
  now: number;
  private heap = createHeap<Item>((a, b) => a.at < b.at || (a.at === b.at && (a.order < b.order || (a.order === b.order && a.seq < b.seq))));
  private seq = 0;
  private actors = new Map<string, EngineActor>();
  private events = new Map<string, EngineEvent>();
  private versions = new Map<string, number>();
  private state = new Map<string, { interruptible: boolean; idle: boolean; busy: boolean; acting?: boolean; booked?: number }>();
  private scheduled = new Map<string, number>();
  private suspended = new Set<string>();
  private completionAt = Infinity;

  constructor(
    start: number,
    private stopAt: number,
    private hooks: EngineHooks = {},
  ) {
    this.now = start;
  }

  addActor(a: EngineActor, firstAt = this.now, restore?: ActorRestore): void {
    this.actors.set(a.id, a);
    this.state.set(a.id, { interruptible: false, idle: false, busy: false });
    if (restore?.idle) {
      // Checkpoint の時点で何もすることが無かった Actor は、起こされるまで動かない
      this.state.get(a.id)!.idle = true;
      return;
    }
    this.enqueueActor(a.id, firstAt);
    if (restore) Object.assign(this.state.get(a.id)!, { interruptible: restore.interruptible, acting: restore.acting, booked: restore.booked });
  }

  /**
   * 今の状態の写し（Checkpoint 用）。手の途中の Actor が居ないところ（run のループの反復の間）で呼ぶ。
   * inFlight は、いま取り出して発火の最中のイベント（「発火の直前」の Checkpoint で、まだ発火していない扱いにする）。
   */
  snapshot(inFlight?: { id: string; at: number }): EngineSnapshot {
    const actors: EngineSnapshot["actors"] = {};
    for (const [id, st] of this.state) {
      const at = this.scheduled.get(id);
      actors[id] = { next_at: st.idle || at === undefined ? null : at, idle: st.idle, interruptible: st.interruptible, ...(st.acting ? { acting: true } : {}), ...(st.booked ? { booked: st.booked } : {}) };
    }
    const events = this.heap
      .toArray()
      .filter((i) => i.kind === "event")
      .sort((a, b) => a.at - b.at || a.seq - b.seq)
      .map((i) => ({ id: i.id, at: i.at }));
    if (inFlight) events.unshift({ id: inFlight.id, at: inFlight.at });
    // 同じ時刻に動く Actor の順番（積んだ順）。戻すときは、この順に addActor して同じ順番を再現する
    const actor_order = this.heap
      .toArray()
      .filter((i) => i.kind === "actor" && i.version === this.versions.get(i.id))
      .sort((a, b) => a.at - b.at || a.order - b.order || a.seq - b.seq)
      .map((i) => i.id);
    return { now: this.now, actors, events, actor_order };
  }

  addEvent(e: EngineEvent): void {
    this.events.set(e.id, e);
    this.heap.push({ at: e.at, order: 0, seq: this.seq++, kind: "event", id: e.id, version: 0 });
  }

  /** 条件で起きるイベントを「今」発火する。 */
  scheduleNow(e: EngineEvent): void {
    this.events.set(e.id, e);
    this.heap.push({ at: this.now, order: 0, seq: this.seq++, kind: "event", id: e.id, version: 0 });
  }

  /**
   * Actor を止める（欠勤）。resume するまで、予定を持たず、起こされても動かない。
   * until はいま手の途中（待ちではない）ならその手が終わる時刻、そうでなければ now。idle は止める前から何もすることが無かったか。
   */
  suspend(actorId: string): { until: number; idle: boolean } {
    const st = this.state.get(actorId)!;
    const cur = this.scheduled.get(actorId);
    const idle = st.idle;
    const until = !idle && !st.interruptible && cur !== undefined ? Math.max(cur, this.now) : this.now;
    this.suspended.add(actorId);
    // 手の途中なら、その手を終える予定だけ残す
    if (!st.acting) this.versions.set(actorId, (this.versions.get(actorId) ?? 0) + 1);
    st.idle = true;
    st.interruptible = false;
    return { until, idle };
  }

  /** 止めた Actor を戻す。at を渡せばその時刻に動く。省けば、起こされるまで動かない。 */
  resume(actorId: string, at?: number): void {
    this.suspended.delete(actorId);
    if (at !== undefined) this.enqueueActor(actorId, Math.max(at, this.now));
  }

  /** 起こす。idle の Actor と、待ち（interruptible）の Actor にだけ効く。手の途中の Actor と、止めた Actor は邪魔しない。 */
  wake(actorId: string, at = this.now, opts: { onlyWaiting?: boolean } = {}): boolean {
    const st = this.state.get(actorId);
    if (!st || st.busy || this.suspended.has(actorId)) return false;
    if (opts.onlyWaiting ? st.interruptible : st.idle || st.interruptible) {
      const t = Math.max(at, this.now);
      // 待ちの予定より遅く起こすことはしない（起こす時刻が予定より後なら、そのままにする）
      const cur = this.scheduled.get(actorId);
      if (!st.idle && cur !== undefined && cur <= t) return false;
      this.enqueueActor(actorId, t);
      return true;
    }
    return false;
  }

  /** 全員の直前の手が終わってから一緒に働く。待機中の人は今から参加できる。 */
  reserveWork(ids: string[], duration: number) {
    const people = ids.filter((id) => !this.suspended.has(id));
    let start = this.now;
    for (const id of people) {
      const st = this.state.get(id)!;
      if (!st.idle && !st.interruptible) start = Math.max(start, this.scheduled.get(id) ?? this.now);
    }
    const end = start + duration;
    for (const id of people) {
      const st = this.state.get(id)!;
      st.interruptible = false;
      // 手の途中の人は、その手を終えてから加わる
      if (st.acting) st.booked = end;
      else this.enqueueActor(id, end);
    }
    return { people, start, end };
  }

  /** 停止条件を満たした手に仕事が続くとき、その終了まで時計を進める。 */
  completeAt(at: number): void {
    this.completionAt = Math.min(this.completionAt, at);
  }

  /** 待ち（interruptible）の Actor か。 */
  isWaiting(actorId: string): boolean {
    return Boolean(this.state.get(actorId)?.interruptible);
  }

  private enqueueActor(id: string, at: number): void {
    const v = (this.versions.get(id) ?? 0) + 1;
    this.versions.set(id, v);
    const st = this.state.get(id)!;
    st.idle = false;
    this.scheduled.set(id, at);
    this.heap.push({ at, order: 1, seq: this.seq++, kind: "actor", id, version: v });
  }

  /** 次の予定より手前まで時計を進める（beforeAdvance の中で、本物の時間に合わせて少しずつ進めるとき）。 */
  async passTo(at: number): Promise<void> {
    await this.advanceTo(at);
  }

  private async advanceTo(at: number): Promise<void> {
    if (at <= this.now) return;
    this.now = at;
    await this.hooks.onAdvance?.(at);
  }

  async run(): Promise<{ reason: StopReason; now: number }> {
    for (;;) {
      const lim = this.hooks.shouldStop?.(this.now);
      if (lim) return { reason: lim, now: this.now };
      let top = this.heap.peek();
      // 古い予約は先に捨てる（進める前の判定に使わない）
      while (top && top.kind === "actor" && top.version !== this.versions.get(top.id)) {
        this.heap.pop();
        top = this.heap.peek();
      }
      if (this.hooks.beforeAdvance && (!top || top.at > this.now)) {
        if (await this.hooks.beforeAdvance(this.now, top ? Math.min(top.at, this.stopAt, this.completionAt) : Infinity)) continue;
      }
      if (this.hooks.atRest) {
        const stop = await this.hooks.atRest(this.now, top ? { at: top.at, kind: top.kind, id: top.id } : null);
        if (stop === "again") continue;
        if (stop) return { reason: stop, now: this.now };
      }
      if (this.completionAt < this.stopAt && this.completionAt <= (top?.at ?? Infinity)) {
        await this.advanceTo(this.completionAt);
        return { reason: "stop_condition", now: this.now };
      }
      if (!top) return { reason: "quiescent", now: this.now };
      if (top.at >= this.stopAt) {
        await this.advanceTo(this.stopAt);
        return { reason: "stop_time", now: this.now };
      }
      this.heap.pop();
      if (top.kind === "actor" && top.version !== this.versions.get(top.id)) continue; // 古い予約
      await this.advanceTo(top.at);

      if (top.kind === "event") {
        await this.events.get(top.id)!.fire(this.now);
        const next = await this.hooks.afterEvent?.(this.now);
        if (next?.fire) for (const e of next.fire) this.scheduleNow(e);
        continue;
      }

      if (this.hooks.beforeTurn) await this.hooks.beforeTurn();
      const actor = this.actors.get(top.id)!;
      const st = this.state.get(top.id)!;
      st.busy = true;
      let res: TurnResult;
      try {
        res = await actor.takeTurn(this.now);
      } finally {
        st.busy = false;
      }
      st.interruptible = false;
      st.acting = res.acting;
      const booked = st.booked ?? 0;
      if (!res.acting) st.booked = undefined;
      if (booked && !res.acting && !this.suspended.has(top.id)) this.enqueueActor(top.id, booked);
      else if (res.idle || this.suspended.has(top.id)) st.idle = true;
      else {
        this.enqueueActor(top.id, this.now + Math.max(0, res.durationMs));
        st.interruptible = Boolean(res.interruptible);
      }
      const after = await this.hooks.afterTurn?.(this.now, top.id);
      if (after?.fire) for (const e of after.fire) this.scheduleNow(e);
      if (after?.stop) return { reason: after.stop, now: this.now };
    }
  }
}
