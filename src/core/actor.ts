// Actor の実行時。1 手 = 観察 → LLM が JSON で 1 手選ぶ → Driver が実行 → facts / actors を記録 → 論理時間を進める。
import { createHash } from "node:crypto";
import { isBrowserAction, isGuiAction, parseDecision, type Action, type ActionOutcome, type AppCall, type CustomAction, type Decision } from "./actions.ts";
import type { EngineActor, TurnResult } from "./engine.ts";
import type { LlmProvider } from "./llm.ts";
import { maskSecrets, type ActorStepRecord, type ObservationRecord, type Omission, type RunLog } from "./records.ts";
import { addPace, noPace, Pacer, paceMs, roundPace, surfaceOf, type Pace, type Surface } from "./pace.ts";
import { actionMemo, recipients, upsertReadMemory, type ReadMemoryEntry } from "./memory.ts";
import { buildPrompt, buildSystem, mailRef, type HistoryEntry } from "./prompt.ts";
import type { WorkstationEvent, WorkstationPort, WorkstationResponse } from "./environment.ts";
import { formatClock, worldTime, type Actor, type Limits, type World } from "./schema.ts";

/** Run 全体で共有するもの。 */
/** 聞こえた発言。to は話しかけられた相手の名前（自分なら「あなた」、全員に向けたものは無し）。 */
export interface HeardRecord {
  fact?: string;
  from: string;
  to?: string;
  text: string;
  /** ほかの人に向けた声が、耳に入った時刻。この声では起きない。 */
  aside?: number;
}

export interface RunContext {
  log: RunLog;
  llm: LlmProvider;
  /** 世界の日付（仮想時計が始まる日。YYYY-MM-DD）。人に見える時刻に付ける。 */
  date: string;
  limits: Limits;
  counters: { llmCalls: number; costUsd: number; step: number; llmWallMs: number };
  /** 立てると、エンジンが次の反復で `limit:<理由>` で止める。 */
  limitHit: string | null;
  /** 聞こえた say（宛先 Actor ごとの待ち行列）。 */
  heard: Map<string, HeardRecord[]>;
  wake(actorId: string): void;
  /** この Actor の声が届く（同じ Location、または access で繋がる）ほかの Actor。away は席にいない（欠勤中）。 */
  listenersOf(actorId: string): { id: string; name: string; away?: boolean }[];
  /** 同じ Location の人のうち、席にいない人の名前（見れば分かること）。 */
  emptySeats?(actorId: string): string[];
  actorByAddress(addr: string): string | undefined;
  /** メール・ファイルが動いた。Scenario の条件を評価し直してほしい。 */
  markDirty(): void;
  /** ブラウザーの操作が終わった（壁時計）。AI の代役への依頼が届くのを、時計を進める前に少し待つため。 */
  noteBrowserAction?(actorId: string): void;
  /** 呼ぶ側が足した手。 */
  actions?: readonly CustomAction[];
  /** false なら、ブラウザーが無い。 */
  browser?: boolean;
  /** 呼ぶ側が中止すると立つ。 */
  signal?: AbortSignal;
  /** 足した手からの知らせ（メール）。 */
  notify?(m: { to: string; subject: string; body: string; by: string; author: string; step: number; now: number }): Promise<void>;
}

export const MAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** 画面の「同じ画面か」の目印: 見出し・ボタン・リンク・ダイアログなどの役割と名前だけ（入力値や属性は外す）。 */
export function screenSignature(url: string, snapshot: string): string {
  const keep = snapshot
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^- (heading|button|link|dialog|alertdialog|tab|alert|menuitem|banner|navigation)\b/.test(l))
    .map((l) => l.replace(/\s*\[[^\]]*\]/g, "").replace(/:\s.*$/, ""))
    .join("\n");
  return createHash("sha1").update(url.replace(/[?#].*$/, "")).update("\n").update(keep).digest("hex").slice(0, 12);
}

const sha = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 12);

export function describeAction(a: Action): string {
  switch (a.type) {
    case "goto": return `goto ${a.url.replace(/token=[^&\s]+/, "token=…")}`;
    case "click": return `click ${a.ref}`;
    case "fill": return `fill ${a.ref} 「${a.text.slice(0, 60)}${a.text.length > 60 ? "…" : ""}」`;
    case "select": return `select ${a.ref} 「${[a.option].flat().join("、").slice(0, 60)}」`;
    case "press": return `press ${a.key}`;
    case "pick_files": {
      const paths = [a.paths].flat();
      return `pick_files ${paths.slice(0, 5).join("、")}${paths.length > 5 ? ` ほか ${paths.length - 5} 件` : ""}`;
    }
    case "cancel_pick": return "cancel_pick";
    case "look": return "look";
    case "ls": return `ls ${a.path}`;
    case "read_file": return `read_file ${a.path}`;
    case "write_file": return `write_file ${a.path}（${a.content.length} 文字）`;
    case "copy_file": return `copy_file ${a.src} → ${a.dst}`;
    case "move_file": return `move_file ${a.src} → ${a.dst}`;
    case "inbox": return "inbox";
    case "read_mail": return `read_mail ${a.id}`;
    case "send_mail": return `send_mail → ${[a.to].flat().join(",")} 「${a.subject.slice(0, 40)}」`;
    case "say": return `say 「${a.text.slice(0, 60)}」`;
    case "note": return `note 「${a.text.slice(0, 60)}${a.text.length > 60 ? "…" : ""}」`;
    case "wait": return `wait ${a.minutes} 分`;
    case "finish": return "finish";
    case "gui_open": return `gui_open ${a.target}`;
    case "gui_windows": return "gui_windows";
    case "gui_look": return `gui_look${a.query ? ` 「${a.query.slice(0, 40)}」` : ""}`;
    case "gui_click": return `gui_click ${a.ref}`;
    case "gui_type": return `gui_type 「${a.text.slice(0, 60)}${a.text.length > 60 ? "…" : ""}」`;
    case "gui_key": return `gui_key ${a.key}`;
    case "gui_save": return "gui_save";
    case "gui_shot": return "gui_shot";
    case "app": {
      const args = Object.entries(a.args).map(([k, v]) => `${k}=${String(v).slice(0, 60)}`);
      return [a.name, ...args].join(" ");
    }
  }
}

const trunc = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "\n…(以降は省略)" : s);

interface ExecOutcome {
  truncated?: boolean;
  ok: boolean;
  /** Actor に返す文字列。 */
  text: string;
  errorCode?: string;
  /** 失敗の詳細（ブラウザーを動かす道具の呼び出しの記録など）。facts にだけ残す。 */
  errorDetail?: string;
  /** actor_blocked の理由（Driver / LLM 側で止まったもの。アプリのせいではないもの）。 */
  blocked?: string;
  kind: "browser" | "file" | "mail" | "say" | "wait" | "finish" | "note" | "desktop" | "app";
  rpcMs?: number;
  rtt?: number;
  idle?: boolean;
  interruptible?: boolean;
}

/** Checkpoint に保存する Actor の状態（JSON にできる形）。 */
export interface ActorState {
  history: HistoryEntry[];
  listedMail: string[];
  readMail: string[];
  discoveredMail: string[];
  lastBrowser: { url: string; title: string; snapshot: string; omitted?: Omission[] } | null;
  lastWasBrowser: boolean;
  lastResult: string | null;
  lastGui: string | null;
  steps: number;
  consecutiveBlocked: number;
  dwell: { sig: string; count: number; first: number };
  still: { hash: string; count: number };
  repeat: { key: string; count: number };
  capped: boolean;
  waited: boolean;
  notes: string[];
  /** Phase 2c: 読んだものの控え。空なら出さない（2b で取った Checkpoint の digest と同じ形に保つため）。 */
  readMemory?: ReadMemoryEntry[];
  /** Phase 2c: reactive の Actor が対応の最中。false なら出さない。 */
  engaged?: boolean;
  nextCheck?: number;
  resultGap?: Omission;
  lastRead?: ObservationRecord["carried"];
  /** 欠勤中の控え。欠勤していなければ出さない。 */
  absence?: Absence;
  /** 決めて、取りかかっている手。 */
  doing?: Doing;
  /** もう見た行の印。 */
  seen?: string[];
  /** 直前の手の結果に目を通す時間（次の手の前にかかる）。 */
  reading?: Pace;
  /** 直前まで使っていた道具。 */
  surface?: Surface;
}

/** 決めてから終えるまでの間の手。打ち終わる・押し終わる時刻に実行する。 */
interface Doing {
  began: number;
  decision: Decision;
  excerpt: string;
  /** 決めたときに見ていたものの全文と、その範囲。実行するときに記録へ書く。 */
  observed: Omit<ObservationRecord, "blob"> & { text: string };
  llm: ActorStepRecord["llm"];
  pace: Pace;
}

/** 欠勤の控え（changes.ts が書き、Actor の状態として Checkpoint に残る）。 */
export interface Absence {
  /** いなくなる時刻。手の途中で欠勤になったら、その手が終わる時刻。 */
  since: number;
  auto_reply?: string;
  /** 欠勤の前から何もすることが無かった。 */
  was_idle: boolean;
  /** 見終えたメール（欠勤の時点で届いていたものと、欠勤中に数えたもの）。 */
  seen: string[];
  /** 欠勤中に届いて、読まれずに待っているメール。 */
  held: string[];
  /** 自動返信を返し終えた相手。 */
  replied: string[];
}

/** 呼び名（id・名前・名前の一部に「さん」を付けたもの）から、1 人に決まる人。 */
function findPerson(world: World, called: string): World["actors"][number] | undefined {
  const exact = world.actors.find((x) => x.id === called || x.name === called);
  if (exact) return exact;
  const short = called.replace(/(さん|様|君)$/, "").trim();
  const hit = short ? world.actors.filter((x) => x.name.replace(/\s/g, "").includes(short.replace(/\s/g, ""))) : [];
  return hit.length === 1 ? hit[0] : undefined;
}

/** 1 文字の名前を、呼ばれたと分かる続き方。 */
const CALLED = "(?=さん|さま|様|氏|君|くん|ちゃん|先生|課長|部長|係長|主任)";
/** 文の中で、その人の名前（名字だけ・下の名前だけも）が呼ばれているか。1 文字の名前は、ほかの語の一部に当たるので、敬称か役職が続くときだけ。 */
const namedIn = (text: string, name: string) =>
  [name, ...name.split(/\s+/)].some((x) => ([...x].length > 1 ? text.includes(x) : /^\p{L}$/u.test(x) && new RegExp(`(?<!\\p{Script=Han})${x}${CALLED}`, "u").test(text)));

export class ActorRuntime implements EngineActor {
  readonly id: string;
  private system: string;
  private calendarDay = 0;
  /** この人が使える、足した手。 */
  private custom: readonly CustomAction[];
  private addr: string;
  private history: HistoryEntry[] = [];
  private listedMail = new Set<string>();
  private readMail = new Set<string>();
  private discoveredMail = new Set<string>();
  private lastBrowser: { url: string; title: string; snapshot: string; omitted?: Omission[] } | null = null;
  private lastWasBrowser = false;
  private lastResult: string | null = null;
  /** 直前の gui_look の一覧（gui_click の ref を確かめる）。 */
  private lastGui: string | null = null;
  private steps = 0;
  private consecutiveBlocked = 0;
  private dwell = { sig: "", count: 0, first: 0 };
  private still = { hash: "", count: 0 };
  private repeat = { key: "", count: 0 };
  private capped = false;
  private waited = false;
  /** 自分用のメモ（作業記憶）。Actor が note で書いたものだけ。古いものから落とす。 */
  private notes: string[] = [];
  static readonly MAX_NOTES = 20;
  /** 読んだメール・ファイルの、読んだときの最新の中身（この Actor が実際に読んだものだけ。src/memory.ts）。 */
  private readMemory: ReadMemoryEntry[] = [];
  /** reactive の Actor が、メール・声かけに対応している最中（finish か wait で false に戻る）。 */
  private engaged = false;
  private nextCheck?: number;
  private resultGap?: Omission;
  private lastRead?: ObservationRecord["carried"];
  private resultOf?: number;

  private rest(now: number): TurnResult {
    const minutes = this.actor.app_check_minutes;
    if (this.actor.behavior !== "reactive" || !minutes) return { durationMs: 0, idle: true };
    this.nextCheck = now + minutes * 60_000;
    return { durationMs: minutes * 60_000, interruptible: true };
  }
  /** 欠勤中なら控え。いない間は takeTurn が呼ばれない（engine.suspend）。 */
  absence: Absence | null = null;
  private doing: Doing | null = null;
  private seen = new Set<string>();
  private reading: Pace | null = null;
  private surface?: Surface;
  private pacer: Pacer;
  llmCalls = 0;
  llmWallMs = 0;

  /** 時刻 now に席にいないか。欠勤になっても、手の途中の間はまだ席にいる。 */
  awayAt(now: number): boolean {
    return this.absence !== null && now >= this.absence.since;
  }

  /** 今ブラウザーで開いているページのホスト（無ければ null）。 */
  get browserHost(): string | null {
    if (!this.lastBrowser) return null;
    try {
      return new URL(this.lastBrowser.url).hostname;
    } catch {
      return null;
    }
  }

  constructor(
    private actor: Actor,
    private world: World,
    private rpc: WorkstationPort,
    private ctx: RunContext,
  ) {
    this.id = actor.id;
    this.custom = (ctx.actions ?? []).filter((a) => !a.people || a.people.includes(actor.id));
    this.pacer = new Pacer(actor.tool_proficiency, [actor.pace, world.pace]);
    this.system = this.makeSystem(0);
    this.addr = world.infrastructure.workstations[actor.workstation].mail;
  }

  get systemPrompt(): string {
    return this.system;
  }

  private makeSystem(now: number): string {
    return buildSystem(this.actor, this.world, { actions: this.custom, browser: this.ctx.browser, date: this.ctx.date, now });
  }

  recordWork(name: string, minutes: number): void {
    this.lastResult = [this.lastResult, `「${name}」に ${minutes} 分かかりました。`].filter(Boolean).join("\n");
  }

  /** 時間切れなどで、終えられなかった手を記録に残す。 */
  leaveUnfinished(now: number): void {
    if (!this.doing) return;
    const { began, decision } = this.doing;
    this.ctx.log.fact(now, "action_unfinished", { actor: this.id, action: decision.action.type, desc: describeAction(decision.action), began });
  }

  /** 1 手は 2 回に分かれる。決めた時刻から人の時間が過ぎた後に、実行する（書いたものが届くのは、書き終わった時刻）。 */
  async takeTurn(now: number): Promise<TurnResult> {
    if (this.doing) return this.finishAction(this.doing, now);
    if (this.absence) return { durationMs: 0, idle: true };
    return this.decide(now);
  }

  private async decide(now: number): Promise<TurnResult> {
    const { ctx } = this;
    const L = ctx.limits;
    if (ctx.limitHit || this.capped) return { durationMs: 0, idle: true };
    if (this.steps >= L.max_steps_per_actor) {
      this.capped = true;
      ctx.log.fact(now, "actor_step_cap", { actor: this.id, steps: this.steps });
      return { durationMs: 0, idle: true };
    }

    // ---- 観察 ----
    const inbox = await this.rpc.call("mail.list", { to: this.addr, limit: 50 });
    this.recordEvents(inbox.events, undefined, now);
    let unseen = 0;
    let unread = 0;
    const newMail: { id: string; from: string; subject: string }[] = [];
    if (inbox.ok) {
      for (const m of inbox.result.messages as { id: string; from: string; from_name?: string; subject: string }[]) {
        if (m.from === this.addr) continue;
        if (!this.readMail.has(m.id)) unread++;
        if (!this.discoveredMail.has(m.id)) {
          this.discoveredMail.add(m.id);
          ctx.log.fact(now, "mail_received", { actor: this.id, mail_id: m.id, from: m.from, subject: m.subject });
        }
        if (!this.listedMail.has(m.id)) {
          unseen++;
          if (newMail.length < 5) newMail.push({ id: m.id, from: m.from_name ? `${m.from_name} <${m.from}>` : m.from, subject: m.subject });
        }
      }
    }
    const voices = ctx.heard.get(this.id) ?? [];
    // 返事をするだけの人（reactive）: 読んでいないメールも声かけも無ければ、考えずに寝る。届いたら起きて、finish するまで対応する
    if (this.actor.behavior === "reactive" && !this.engaged) {
      const check = this.nextCheck !== undefined && now >= this.nextCheck;
      if (!check && unread === 0 && voices.every((h) => h.aside)) return this.rest(now);
      if (check) {
        this.waited = true;
        this.lastResult = "定期確認の時刻です。アプリを開いて、新しい仕事があるか確かめてください。";
        this.resultOf = this.resultGap = this.lastRead = undefined;
      }
      this.engaged = true;
      ctx.log.fact(now, "actor_woke", { actor: this.id, unread, heard: voices.length });
    }
    const heard = voices.splice(0);
    let reading = this.reading ?? noPace();
    if (newMail.length) reading = addPace(reading, this.pacer.read(newMail.map((m) => m.subject).join("\n"), "list", this.seen));
    // ほかの人あての声は、手を動かしている間や待っている間に耳に入っている
    for (const h of heard) if (!h.aside) reading = addPace(reading, this.pacer.speak(h.text));
    // 待ちから戻ったら、開いていた画面を見直す（look を何度も挟まなくても、変化に気づける）
    let screenChanged = false;
    if (this.waited && this.lastBrowser) {
      const r = await this.rpc.call("browser.snapshot", {}, 45_000);
      this.recordEvents(r.events, undefined, now);
      if (r.ok) {
        const res = r.result as { url: string; title: string; snapshot: string; screenshot_b64?: string };
        if (sha(res.snapshot) !== sha(this.lastBrowser.snapshot) || res.url !== this.lastBrowser.url) {
          screenChanged = true;
          this.lastBrowser = { url: res.url, title: res.title, snapshot: res.snapshot, omitted: r.result.omitted };
          this.lastWasBrowser = true;
          reading = addPace(reading, this.pacer.read(res.snapshot, "screen", this.seen));
          let shot: string | undefined;
          if (res.screenshot_b64) shot = ctx.log.saveScreenshot(`${String(ctx.counters.step + 1).padStart(3, "0")}-${this.id}-w.jpg`, res.screenshot_b64);
          ctx.log.fact(now, "screen_changed_while_waiting", { actor: this.id, step: ctx.counters.step + 1, url: res.url, screenshot: shot, snapshot: ctx.log.blob(res.snapshot) });
        }
      }
    }
    this.waited = false;
    const browser = this.lastBrowser
      ? { url: this.lastBrowser.url, title: this.lastBrowser.title, snapshot: this.lastWasBrowser ? this.lastBrowser.snapshot : null }
      : null;
    const obsInput = {
      date: ctx.date,
      now,
      emptySeats: ctx.emptySeats?.(this.id) ?? [],
      history: this.history,
      newMailCount: unseen,
      newMail,
      heard,
      lastResult: this.lastResult,
      browser,
      screenChanged,
      notes: this.notes,
      readMemory: this.readMemory,
    };

    // ---- 考える（LLM。失敗や形式違いは 1 回だけやり直す） ----
    const day = Math.floor(now / 86_400_000);
    if (this.calendarDay !== day) {
      this.system = this.makeSystem(now);
      this.calendarDay = day;
    }
    const usage = { wall: 0, api: 0, inTok: 0, outTok: 0, cacheC: 0, cacheR: 0, cost: 0, calls: 0 };
    let decision: Decision | null = null;
    let blocked: string | undefined;
    let blockedMsg = "";
    let retryNote: string | undefined;
    let observation = "";
    for (let attempt = 0; attempt < 2 && !ctx.signal?.aborted; attempt++) {
      if (ctx.counters.llmCalls >= L.max_llm_calls) {
        ctx.limitHit = "max_llm_calls";
        break;
      }
      const built = buildPrompt(obsInput, retryNote);
      if (attempt === 0) observation = built.observation;
      ctx.counters.llmCalls++;
      this.llmCalls++;
      const r = await ctx.llm.complete({ actorId: this.id, system: this.system, prompt: built.prompt, signal: ctx.signal });
      usage.calls++;
      usage.wall += r.wallMs;
      usage.api += r.apiMs ?? 0;
      usage.inTok += r.usage.inputTokens;
      usage.outTok += r.usage.outputTokens;
      usage.cacheC += r.usage.cacheCreationTokens;
      usage.cacheR += r.usage.cacheReadTokens;
      usage.cost += r.costUsd;
      ctx.counters.costUsd += r.costUsd;
      ctx.counters.llmWallMs += r.wallMs;
      this.llmWallMs += r.wallMs;
      if (ctx.signal?.aborted) break;
      if (r.error) {
        blocked = "llm_error";
        blockedMsg = r.error;
        retryNote = undefined;
        ctx.log.fact(now, "llm_retry", { actor: this.id, reason: "llm_error", message: r.error.slice(0, 200) });
        continue;
      }
      const p = parseDecision(r.text, this.custom);
      if (p.ok) {
        decision = p.decision;
        blocked = undefined;
        break;
      }
      blocked = p.reason === "parse" ? "llm_parse" : "invalid_action";
      blockedMsg = `${p.message} / 返事: ${r.text.slice(0, 200)}`;
      retryNote = p.message;
      ctx.log.fact(now, "llm_retry", { actor: this.id, reason: blocked, message: p.message.slice(0, 200) });
    }
    if (ctx.counters.costUsd >= L.max_cost_usd && !ctx.limitHit) ctx.limitHit = "max_cost_usd";
    // 中止された手は打たない（途中の返事を「決められなかった」と数えない）
    if (ctx.signal?.aborted) return { durationMs: 0, idle: true };
    // 上限で考える前に止まった手は、詰まり（actor_blocked）ではない。手として数えず、止まるのは run の側が limit_exceeded で記録する
    if (!decision && usage.calls === 0 && ctx.limitHit) return { durationMs: 0, idle: true };

    this.reading = null;
    const llm = {
      wall_ms: usage.wall,
      api_ms: usage.api || undefined,
      input_tokens: usage.inTok,
      output_tokens: usage.outTok,
      cache_creation_tokens: usage.cacheC,
      cache_read_tokens: usage.cacheR,
      cost_usd: usage.cost,
    };
    const excerpt = observation.slice(0, 700);
    const full = maskSecrets(observation);
    const screen = browser?.snapshot && maskSecrets(browser.snapshot);
    const result = obsInput.lastResult && maskSecrets(obsInput.lastResult);
    const end = full.length - (screen?.length ?? 0);
    const start = result ? full.lastIndexOf(result, end - result.length) : -1;
    const omitted = [...(screen ? this.lastBrowser?.omitted ?? [] : []), ...(this.resultGap ? [this.resultGap] : [])];
    const observed: Doing["observed"] = {
      text: full,
      ...(screen ? { screen: { url: browser!.url, start: end, end: full.length } } : {}),
      ...(start >= 0 ? { resultOf: this.resultOf, result: [start, start + result!.length] as [number, number] } : {}),
      ...(!this.resultOf && this.lastRead ? { carried: this.lastRead } : {}),
      ...(heard.length ? { heard: heard.flatMap(h => h.fact ?? []) } : {}),
      ...(omitted.length ? { omitted } : {}),
    };

    if (!decision) {
      this.steps++;
      const step = ++ctx.counters.step;
      this.reading = reading;
      this.consecutiveBlocked++;
      const reason = blocked ?? "llm_error";
      ctx.log.fact(now, "actor_blocked", { actor: this.id, step, reason, message: blockedMsg.slice(0, 300) });
      ctx.log.step({ step, t: now, actor: this.id, observation_excerpt: excerpt, observation: usage.calls ? this.keepObserved(observed) : undefined, thought: "", action: null, result: `(決められなかった: ${reason})`, llm: usage.calls ? llm : null, blocked: reason });
      this.lastWasBrowser = false;
      if (this.consecutiveBlocked >= 6) {
        this.capped = true;
        ctx.log.fact(now, "actor_gave_up", { actor: this.id, step, reason: "consecutive_blocked" });
        return { durationMs: 0, idle: true };
      }
      return { durationMs: 30_000 };
    }

    const action = decision.action;
    let existing: string | undefined;
    if (action.type === "write_file") {
      const r = await this.rpc.call("fs.read", { path: action.path }, 30_000);
      this.recordEvents(r.events, undefined, now);
      if (r.ok && !r.result.binary) existing = String(r.result.text ?? "");
    }
    const pace = roundPace(addPace(reading, this.pacer.act(action, {
      source: `${this.system}\n${observation}`,
      screen: this.lastBrowser?.snapshot ?? "",
      existing,
      surface: this.surface,
    })));
    this.doing = { began: now, decision, excerpt, observed, llm, pace };
    // 待つ・終えるは、決めた時から始まる（結果を読む時間は待つ間に重なり、その間の知らせにも気づける）
    if (action.type === "wait" || action.type === "finish") return this.finishAction(this.doing, now);
    return { durationMs: paceMs(pace), acting: true };
  }

  private keepObserved({ text, ...rest }: Doing["observed"]): ObservationRecord {
    const { log } = this.ctx;
    return { blob: log.blob(text, rest.screen && rest.resultOf ? log.steps[rest.resultOf - 1]?.snapshot : undefined), ...rest };
  }

  /** 終える時刻になった手を実行して、記録する。 */
  private async finishAction({ began, decision, excerpt, observed, llm, pace }: Doing, now: number): Promise<TurnResult> {
    const { ctx } = this;
    this.doing = null;
    if (ctx.signal?.aborted) return { durationMs: 0, idle: true };
    this.steps++;
    const step = ++ctx.counters.step;
    const { action } = decision;
    const desc = describeAction(action);
    const before = this.lastBrowser?.snapshot ?? "";
    const out = await this.execute(action, step, now);
    const blockedNow = out.blocked;
    if (blockedNow) {
      this.consecutiveBlocked++;
      ctx.log.fact(now, "actor_blocked", { actor: this.id, step, reason: blockedNow, message: out.text.slice(0, 300), action: desc });
    } else this.consecutiveBlocked = 0;

    ctx.log.fact(now, "action_result", {
      actor: this.id,
      step,
      kind: out.kind,
      action: action.type === "app" ? action.name : action.type,
      desc,
      ok: out.ok,
      error_code: out.errorCode,
      error_detail: out.errorDetail,
      ms: out.rpcMs,
      rtt: out.rtt,
    });

    // 同じ操作の繰り返し
    const key = JSON.stringify(action), stillWaiting = action.type === "wait" && this.repeat.key.startsWith('{"type":"wait"');
    if (key === this.repeat.key) this.repeat.count++;
    else this.repeat = { key, count: 1 };
    if ([3, 5, 8].includes(this.repeat.count)) ctx.log.fact(now, "repeated_action", { actor: this.id, step, count: this.repeat.count, action: desc });

    const shot = (out as ExecOutcome & { screenshot?: string; snapshot?: string }).screenshot;
    const snap = (out as ExecOutcome & { snapshot?: string }).snapshot;
    ctx.log.step({
      step,
      t: now,
      began,
      pace,
      actor: this.id,
      observation_excerpt: excerpt, observation: this.keepObserved(observed),
      response: ctx.log.blob(out.text),
      thought: decision.thought,
      action,
      // 読んだ文書・メールは長めに残す（評価役が、手順の決まりと実際の進め方を照らすため）
      result: trunc(out.text, action.type === "read_file" || action.type === "read_mail" ? 1600 : 400),
      llm,
      blocked: blockedNow,
      screenshot: shot,
      snapshot: snap,
    });

    this.resultOf = step;
    this.lastRead = !out.ok ? undefined
      : action.type === "read_mail" ? { kind: "mail", object: action.id }
      : action.type === "read_file" ? { kind: "file", object: action.path }
      : action.type === "app" ? { kind: "app", object: String(action.args.object ?? action.args.id ?? action.name) }
      : undefined;
    const limit = out.kind === "desktop" ? 6000 : 2500;
    this.resultGap = out.text.length > limit || out.truncated
      ? { unit: "char", start: Math.min(limit, out.text.length), end: out.truncated ? null : out.text.length } : undefined;
    this.lastResult = trunc(out.text, limit);
    this.surface = surfaceOf(action) ?? this.surface;
    this.reading = this.takeIn(action, out);
    const memo = out.ok ? actionMemo(action, before, this.lastBrowser?.snapshot ?? "", out.text) : undefined;
    const summary = memo && (out.kind === "browser" || action.type === "say") ? memo : `${desc} → ${out.ok ? "うまくいった" : "うまくいかなかった"}`;
    this.history.push({
      t: now,
      line: summary + (decision.thought ? `（考え: ${decision.thought.slice(0, 80)}）` : ""),
      ...(memo ? { memo } : {}),
      ...(out.ok && action.type === "send_mail" ? { recipients: recipients(action.to) } : {}),
    });
    if (this.consecutiveBlocked >= 6) {
      this.capped = true;
      ctx.log.fact(now, "actor_gave_up", { actor: this.id, step, reason: "consecutive_blocked" });
      return { durationMs: 0, idle: true };
    }
    if (out.idle) return this.rest(now);
    // 返事をするだけの人は、決めた時刻に戻ってもまた待つだけなら、寝る（次の連絡で起きる）。待ちで回り続けて LLM の呼び出しを使わない
    if (this.actor.behavior === "reactive" && stillWaiting) {
      this.engaged = false;
      return this.rest(now);
    }
    return { durationMs: action.type === "wait" ? Math.max(action.minutes * 60_000, paceMs(pace)) : 0, interruptible: out.interruptible };
  }

  /** 手の結果のうち、新しく目に入ったものを読む時間。自分の書いたものは、もう見たものになる。 */
  private takeIn(action: Action, out: ExecOutcome): Pace {
    const own = action.type === "write_file" ? action.content : action.type === "send_mail" ? action.body : action.type === "fill" || action.type === "gui_type" ? action.text : "";
    if (own) this.pacer.read(own, "text", this.seen);
    // 模擬の都合で止まった手の断り書きは、人の職場には無い
    if (out.blocked || ["say", "note", "wait", "finish"].includes(action.type)) return noPace();
    if (out.ok && out.kind === "browser") return this.pacer.read(this.lastBrowser?.snapshot ?? "", "screen", this.seen);
    const how = action.type === "ls" || action.type === "inbox" ? "list" : action.type === "gui_look" ? "screen" : "text";
    return this.pacer.read(this.lastResult ?? "", how, this.seen);
  }

  // ------------------------------------------------------------------
  private async execute(a: Action, step: number, now: number): Promise<ExecOutcome & { screenshot?: string; snapshot?: string }> {
    const { ctx } = this;
    this.lastWasBrowser = isBrowserAction(a);

    if (isBrowserAction(a)) return await this.browserStep(a, step, now);
    if (isGuiAction(a)) return await this.guiStep(a, step, now);
    if (a.type === "app") return await this.appStep(a, step, now);

    switch (a.type) {
      case "wait":
        this.waited = true;
        return { ok: true, kind: "wait", text: `${a.minutes} 分まで待つことにしました。`, interruptible: true };
      case "note": {
        this.notes.push(a.text.replace(/\s+/g, " ").trim());
        if (this.notes.length > ActorRuntime.MAX_NOTES) this.notes.splice(0, this.notes.length - ActorRuntime.MAX_NOTES);
        ctx.log.fact(now, "note_written", { actor: this.id, step, chars: a.text.length, notes: this.notes.length });
        return { ok: true, kind: "note", text: "メモに書きました。" };
      }
      case "finish":
        this.engaged = false;
        ctx.log.fact(now, "actor_finished", { actor: this.id, step });
        return { ok: true, kind: "finish", text: "作業を終えました。", idle: true };
      case "say": {
        const all = ctx.listenersOf(this.id);
        // 席にいない人には届かない（後から聞くこともない）
        const ls = all.filter((l) => !l.away);
        const absent = all.filter((l) => l.away);
        const target = a.to ? findPerson(this.world, a.to) : undefined;
        // to は話しかけた相手（World の人なら id、当てはまらなければ書かれたまま、全員に向けたものは null）
        const said = ctx.log.fact(now, "say", { actor: this.id, step, to: target?.id ?? a.to ?? null, text: a.text, heard_by: ls.map((l) => l.id), ...(absent.length ? { absent: absent.map((l) => l.id) } : {}) });
        const missed = absent.filter((l) => !ls.length || l.id === target?.id).map((l) => l.name);
        const note = missed.length ? `（${missed.join("、")}は席にいません）` : "";
        if (!ls.length) return { ok: true, kind: "say", text: note || "（声が届く範囲に誰もいない）" };
        // 相手が聞いているなら、手を止めるのはその人と、名前の出た人だけ。ほかの人には聞こえていて、次に手を打つときに目に入る
        const answered = ls.some((l) => l.id === target?.id);
        for (const l of ls) {
          const aside = answered && l.id !== target?.id && !namedIn(a.text, l.name);
          const q = ctx.heard.get(l.id) ?? [];
          q.push({ fact: said.id, from: this.actor.name, ...(a.to ? { to: l.id === target?.id ? "あなた" : (target?.name ?? a.to) } : {}), text: a.text, ...(aside ? { aside: now } : {}) });
          ctx.heard.set(l.id, q);
          if (!aside) ctx.wake(l.id);
        }
        return { ok: true, kind: "say", text: `${ls.map((l) => l.name).join("、")}に伝えました。${note}` };
      }
      default:
    }

    // ---- ファイル / メール（RPC） ----
    let op: string;
    let args: Record<string, unknown>;
    let kind: "file" | "mail" = "file";
    switch (a.type) {
      case "ls": op = "fs.ls"; args = { path: a.path }; break;
      case "read_file": op = "fs.read"; args = { path: a.path }; break;
      case "write_file": op = "fs.write"; args = { path: a.path, content: a.content }; break;
      case "copy_file": op = "fs.copy"; args = { src: a.src, dst: a.dst }; break;
      case "move_file": op = "fs.move"; args = { src: a.src, dst: a.dst }; break;
      case "inbox": op = "mail.list"; args = { to: this.addr, limit: 50 }; kind = "mail"; break;
      case "read_mail": op = "mail.read"; args = { id: a.id }; kind = "mail"; break;
      case "send_mail": {
        const to = recipients(a.to);
        const bad = to.filter((t) => !MAIL_RE.test(t));
        if (!to.length || bad.length) {
          return { ok: false, kind: "mail", errorCode: "BAD_ADDRESS", text: `宛先がメールアドレスの形ではありません: ${(bad.length ? bad : to).join(", ") || "(空)"}` };
        }
        op = "mail.send";
        args = { from: this.addr, from_name: this.actor.name, to, subject: a.subject, body: a.body };
        kind = "mail";
        break;
      }
      default:
        return { ok: false, kind: "file", errorCode: "UNKNOWN_ACTION", text: "未対応の操作" };
    }
    const r = await this.rpc.call(op, args, 30_000);
    this.recordEvents(r.events, step, now);
    const base = { kind, rpcMs: r.ms, rtt: r.rtt };
    if (!r.ok) {
      const code = r.error?.code ?? "ERROR";
      const driverSide = code === "RPC_TIMEOUT" || code === "RPC_CLOSED";
      return { ...base, ok: false, errorCode: code, blocked: driverSide ? "driver_error" : undefined, text: `失敗: ${r.error?.message ?? code}` };
    }
    const res = r.result;
    switch (a.type) {
      case "ls": {
        const e = res.entries as { name: string; type: string; size: number }[];
        return { ...base, ok: true, text: `${res.path} の中身:\n` + (e.length ? e.map((x) => (x.type === "dir" ? `- ${x.name}/（フォルダー）` : `- ${x.name}（${x.size} バイト）`)).join("\n") : "（空）") };
      }
      case "read_file":
        if (!res.binary) this.readMemory = upsertReadMemory(this.readMemory, { kind: "file", key: String(res.path), label: String(res.path), content: String(res.text ?? ""), truncated: Boolean(res.truncated), step, t: now });
        return { ...base, ok: true, truncated: res.truncated, text: res.binary ? `${res.path} は文字のファイルではありません（${res.size} バイト）` : `${res.path}:\n${res.text}${res.truncated ? "\n…(以降は省略)" : ""}` };
      case "write_file":
        ctx.log.fact(now, res.created ? "file_created" : "file_modified", { actor: this.id, step, path: res.path, bytes: res.bytes });
        // 読んで控えにあるファイルを自分で書き換えたなら、控えは自分が書いた中身に替える（古い中身を見せない）
        if (this.readMemory.some((e) => e.kind === "file" && e.key === String(res.path))) {
          this.readMemory = upsertReadMemory(this.readMemory, { kind: "file", key: String(res.path), label: String(res.path), content: a.content, step, t: now });
        }
        ctx.markDirty();
        return { ...base, ok: true, text: `${res.path} に書きました（${res.bytes} バイト）` };
      case "copy_file":
      case "move_file":
        ctx.log.fact(now, res.created === false ? "file_modified" : "file_created", { actor: this.id, step, path: res.dst, from: res.src, op: a.type });
        // 動かしたファイルの元の場所の控えは、もう当てにならない
        if (a.type === "move_file") this.readMemory = this.readMemory.filter((e) => !(e.kind === "file" && e.key === String(res.src)));
        ctx.markDirty();
        return { ...base, ok: true, text: `${res.src} → ${res.dst}` };
      case "inbox": {
        const ms = res.messages as { id: string; from: string; from_name: string; subject: string }[];
        for (const m of ms) this.listedMail.add(m.id);
        const lines = ms.map((m) => `- ${mailRef(m.id)} ${this.readMail.has(m.id) ? "" : "（未読）"}差出人: ${m.from_name || m.from} <${m.from}> / 件名: ${m.subject}`);
        return { ...base, ok: true, text: ms.length ? `受信メール ${ms.length} 通:\n${lines.join("\n")}` : "受信メールはありません。" };
      }
      case "read_mail": {
        this.readMail.add(res.id);
        this.listedMail.add(res.id);
        this.readMemory = upsertReadMemory(this.readMemory, {
          kind: "mail",
          from: String(res.from),
          key: String(res.id),
          label: `差出人: ${res.from} / 宛先: ${(res.to as string[]).join(", ")} / 件名: ${res.subject}`,
          content: String(res.text ?? ""),
          truncated: String(res.text ?? "").length >= 6000,
          step,
          t: now,
        });
        return { ...base, ok: true, truncated: res.truncated, text: `差出人: ${res.from}\n宛先: ${res.to.join(", ")}\n件名: ${res.subject}\n\n${res.text}` };
      }
      case "send_mail": {
        const to = args.to as string[];
        ctx.log.fact(now, "mail_sent", { actor: this.id, step, from: this.addr, to, subject: a.subject, mail_id: res.id });
        for (const t of to) {
          const id = ctx.actorByAddress(t);
          if (id && id !== this.id) ctx.wake(id);
        }
        ctx.markDirty();
        return { ...base, ok: true, text: `送りました（宛先: ${to.join(", ")}）` };
      }
      default:
        return { ...base, ok: true, text: "ok" };
    }
  }

  /** 呼ぶ側が足した手。アプリが断っても投げても、その 1 手の失敗として人物に返す（記録の詰まりにはしない）。 */
  private async appStep(a: AppCall, step: number, now: number): Promise<ExecOutcome> {
    const { ctx } = this;
    const def = this.custom.find((c) => c.name === a.name)!;
    let out: ActionOutcome;
    try {
      out = await def.run(structuredClone(a.args), {
        actor: { id: this.id, name: this.actor.name },
        time: formatClock(now).slice(0, 5),
        nowMs: worldTime(ctx.date, now),
        signal: ctx.signal,
        notify: async (to, subject, body) => ctx.notify?.({ to, subject, body, by: `app:${a.name}`, author: this.id, step, now }),
      });
    } catch (e) {
      const message = String((e as Error)?.message ?? e).slice(0, 500);
      return { ok: false, kind: "app", errorCode: "APP_ERROR", errorDetail: message, text: `エラーになりました: ${message}` };
    }
    const o = typeof out === "string" ? { message: out } : out;
    for (const ev of o.events ?? []) ctx.log.fact(now, "app_event", { actor: this.id, step, action: a.name, event: ev.name, data: ev.data, change: ev.change });
    ctx.markDirty();
    const ok = o.ok !== false;
    return { ok, kind: "app", errorCode: ok ? undefined : "APP_REJECTED", text: o.message };
  }

  private async browserStep(a: Action, step: number, now: number): Promise<ExecOutcome & { screenshot?: string; snapshot?: string }> {
    const { ctx } = this;
    let op: string;
    let args: Record<string, unknown> = {};
    switch (a.type) {
      case "goto": op = "browser.goto"; args = { url: a.url }; break;
      case "click": op = "browser.click"; args = { ref: a.ref }; break;
      case "fill": op = "browser.fill"; args = { ref: a.ref, text: a.text }; break;
      case "select": op = "browser.select"; args = { ref: a.ref, option: a.option }; break;
      case "press": op = "browser.press"; args = { key: a.key }; break;
      case "pick_files": op = "browser.pick_files"; args = { paths: a.paths }; break;
      case "cancel_pick": op = "browser.cancel_pick"; break;
      default: op = "browser.snapshot";
    }
    // ref が今の画面の一覧に無いなら、ブラウザーには渡さない（Actor が番号を取り違えている）
    if ("ref" in a && !(this.lastBrowser && new RegExp(`\\[ref=${a.ref}\\]`).test(this.lastBrowser.snapshot))) {
      return { ok: false, kind: "browser", errorCode: "BAD_REF", blocked: "bad_ref", text: `ref「${a.ref}」は今の画面にありません。画面にある [ref=…] の番号で指定してください。` };
    }
    const r: WorkstationResponse = await this.rpc.call(op, args, 45_000);
    if (a.type === "click" || a.type === "press" || a.type === "select" || a.type === "pick_files") ctx.noteBrowserAction?.(this.id);
    this.recordEvents(r.events, step, now);
    const base = { kind: "browser" as const, rpcMs: r.ms, rtt: r.rtt };
    if (!r.ok) {
      const code = r.error?.code ?? "ERROR";
      const driverSide = code === "RPC_TIMEOUT" || code === "RPC_CLOSED" || code === "BAD_REF";
      // 一覧でない要素に select を使った・無いファイルを選ぼうとした、など（アプリの困りごとではなく、操作の選び間違い）
      const blocked = ["NOT_A_LIST", "NO_PICKER", "PICKER_OPEN", "PICK_NOT_FOUND", "PICK_OUT_OF_REACH"].includes(code) ? "invalid_action" : driverSide ? (code === "BAD_REF" ? "bad_ref" : "driver_error") : undefined;
      return { ...base, ok: false, errorCode: code, errorDetail: r.error?.detail, blocked, text: `うまくいきませんでした: ${r.error?.message ?? code}` };
    }
    // action_note: Workstation が確かめた、その 1 手の結果（「「メッセージ」の欄に入れました。」など）。無ければ一般の言葉
    const res = r.result as { url: string; title: string; snapshot: string; screenshot_b64?: string; action_note?: string; status?: number | null; nav_error?: string };
    this.lastBrowser = { url: res.url, title: res.title, snapshot: res.snapshot, omitted: r.result.omitted };
    let shotPath: string | undefined;
    if (res.screenshot_b64) {
      shotPath = ctx.log.saveScreenshot(`${String(step).padStart(3, "0")}-${this.id}.jpg`, res.screenshot_b64);
      ctx.log.fact(now, "screenshot", { actor: this.id, step, path: shotPath, url: res.url });
    }
    // 見た目が変わらなかった / 同じ画面に居続けている
    const hash = sha(res.snapshot);
    if (a.type !== "look" && a.type !== "goto") {
      if (hash === this.still.hash) this.still.count++;
      else this.still.count = 1;
      if (this.still.count >= 2) ctx.log.fact(now, "no_visible_change", { actor: this.id, step, count: this.still.count, action: describeAction(a), url: res.url });
    } else if (hash !== this.still.hash) this.still.count = 1;
    this.still.hash = hash;
    const sig = screenSignature(res.url, res.snapshot);
    if (sig === this.dwell.sig) this.dwell.count++;
    else this.dwell = { sig, count: 1, first: step };
    if ([5, 8, 12].includes(this.dwell.count)) {
      ctx.log.fact(now, "same_screen_dwell", { actor: this.id, step, count: this.dwell.count, first_step: this.dwell.first, url: res.url, title: res.title, screenshot: shotPath });
    }
    if ("field" in r.result) ctx.log.fact(now, "field_input", { actor: this.id, step, field: r.result.field, hidden: !r.result.field });
    if (r.result.committed) ctx.log.fact(now, "write_response", { actor: this.id, step, status: 204, url: res.url });
    const snapPath = ctx.log.saveSnapshot(`${String(step).padStart(3, "0")}-${this.id}.txt`, `${res.title}\n${res.url}\n\n${res.snapshot}`);
    // 開けなかった・エラーのページ（HTTP 400 以上）は、失敗した操作として数える
    const navCode = a.type !== "goto" ? undefined : res.nav_error ? "NAV_FAILED" : (res.status ?? 0) >= 400 ? "HTTP_ERROR" : undefined;
    const nav = a.type === "goto" ? (res.nav_error ? `開けませんでした: ${res.nav_error}` : `開きました（HTTP ${res.status ?? "?"}）。`) : a.type === "look" ? "画面を見ました。" : (res.action_note ?? "操作しました。");
    return { ...base, ok: !navCode, errorCode: navCode, text: nav, screenshot: shotPath, snapshot: snapPath };
  }

  // ------------------------------------------------------------------
  // デスクトップ（LibreOffice など）。Workstation の gui.* RPC を呼び、窓の一覧・画面の部品・スクリーンショットを返す。
  private async sharedIndex(): Promise<Map<string, string> | null> {
    const r = await this.rpc.call("sys.files_list", { dir: "/mnt/shared" }, 15_000);
    if (!r.ok) return null;
    return new Map((r.result.files as { path: string; size: number; mtime: string }[]).map((f) => [f.path, `${f.size}:${f.mtime}`]));
  }

  private async guiStep(a: Action, step: number, now: number): Promise<ExecOutcome & { screenshot?: string; snapshot?: string }> {
    const { ctx } = this;
    let op: string;
    let args: Record<string, unknown> = {};
    switch (a.type) {
      case "gui_open": op = "gui.open"; args = { target: a.target }; break;
      case "gui_windows": op = "gui.windows"; break;
      case "gui_look": op = "gui.look"; args = { query: a.query, max_nodes: a.max_nodes }; break;
      case "gui_click": op = "gui.click"; args = { ref: a.ref }; break;
      case "gui_type": op = "gui.type"; args = { text: a.text }; break;
      case "gui_key": op = "gui.key"; args = { key: a.key }; break;
      case "gui_save": op = "gui.save"; break;
      default: op = "gui.shot";
    }
    if (a.type === "gui_click" && this.lastGui !== null && !new RegExp(`\\[ref=${a.ref}\\]`).test(this.lastGui)) {
      return { ok: false, kind: "desktop", errorCode: "BAD_REF", blocked: "bad_ref", text: `ref「${a.ref}」は今の画面の一覧にありません。gui_look の結果にある [ref=…] の番号で指定してください。` };
    }
    // 共有フォルダーのファイルの変化は、この 1 手の前後の差で拾う（保存・名前を付けて保存・ダイアログのボタンのどれでも）
    const mayWrite = a.type === "gui_save" || a.type === "gui_key" || a.type === "gui_click" || a.type === "gui_type";
    const before = mayWrite ? await this.sharedIndex() : null;
    const r: WorkstationResponse = await this.rpc.call(op, args, op === "gui.open" ? 110_000 : 100_000);
    this.recordEvents(r.events, step, now);
    const base = { kind: "desktop" as const, rpcMs: r.ms, rtt: r.rtt };
    if (!r.ok) {
      const code = r.error?.code ?? "ERROR";
      const driverSide = code === "RPC_TIMEOUT" || code === "RPC_CLOSED" || code === "BAD_REF" || code === "NO_DESKTOP" || code === "ATSPI_ERROR";
      const blocked = code === "BAD_REF" ? "bad_ref" : code === "NO_DESKTOP" ? "invalid_action" : driverSide ? "driver_error" : undefined;
      return { ...base, ok: false, errorCode: code, errorDetail: r.error?.detail, blocked, text: `うまくいきませんでした: ${r.error?.message ?? code}` };
    }
    const res = r.result as { windows?: { id: string; title: string }[]; snapshot?: string; screenshot_b64?: string; opened?: string; count?: number; truncated?: boolean; action_note?: string };
    const windows = res.windows ?? [];
    let shotPath: string | undefined;
    if (res.screenshot_b64) {
      shotPath = ctx.log.saveScreenshot(`${String(step).padStart(3, "0")}-${this.id}.jpg`, res.screenshot_b64);
      ctx.log.fact(now, "screenshot", { actor: this.id, step, path: shotPath, kind: "desktop", windows: windows.map((w) => w.title) });
    }
    const changed: string[] = [];
    if (before) {
      const after = await this.sharedIndex();
      if (after) {
        for (const [p, sig] of after) {
          const prev = before.get(p);
          if (prev === sig) continue;
          ctx.log.fact(now, prev === undefined ? "file_created" : "file_modified", { actor: this.id, step, path: p, via: "gui", bytes: Number(sig.split(":")[0]) });
          changed.push(p);
        }
        if (changed.length) ctx.markDirty();
      }
    }
    const winLines = windows.length ? `開いている窓:\n${windows.map((w) => `- ${w.title || "(無題)"}`).join("\n")}` : "開いている窓はありません。";
    let text: string;
    let snapPath: string | undefined;
    if (a.type === "gui_look") {
      this.lastGui = res.snapshot ?? "";
      text = `${winLines}\n\n画面の部品（[ref=…] の番号で gui_click できます）:\n${res.snapshot || "(見える部品がありません)"}`;
      snapPath = ctx.log.saveSnapshot(`${String(step).padStart(3, "0")}-${this.id}.txt`, text);
    } else if (a.type === "gui_open") {
      this.lastGui = null;
      text = `開きました: ${res.opened ?? a.target}\n${winLines}`;
    } else if (a.type === "gui_windows" || a.type === "gui_shot") {
      text = winLines;
    } else {
      text = `${res.action_note ?? "操作しました。"}\n${winLines}${changed.length ? `\nファイルが書き換わりました: ${changed.join(", ")}` : ""}`;
    }
    return { ...base, ok: true, truncated: res.truncated, text, screenshot: shotPath, snapshot: snapPath };
  }

  // ------------------------------------------------------------------
  // Checkpoint: Actor の記憶と状態（メモ・会話の履歴・次に動ける時刻の元になるもの）を JSON にして出し入れする。
  exportState(): ActorState {
    return {
      history: structuredClone(this.history),
      listedMail: [...this.listedMail],
      readMail: [...this.readMail],
      discoveredMail: [...this.discoveredMail],
      lastBrowser: this.lastBrowser ? { ...this.lastBrowser } : null,
      lastWasBrowser: this.lastWasBrowser,
      lastResult: this.lastResult,
      lastGui: this.lastGui,
      steps: this.steps,
      consecutiveBlocked: this.consecutiveBlocked,
      dwell: { ...this.dwell },
      still: { ...this.still },
      repeat: { ...this.repeat },
      capped: this.capped,
      waited: this.waited,
      notes: [...this.notes],
      // 2c の状態。既定の値（空・false）のときは出さず、2b の Checkpoint とキーの並びも digest も変えない
      ...(this.readMemory.length ? { readMemory: this.readMemory.map((e) => ({ ...e })) } : {}),
      ...(this.nextCheck !== undefined ? { nextCheck: this.nextCheck } : {}),
      ...(this.lastRead ? { lastRead: this.lastRead } : {}),
      ...(this.resultGap ? { resultGap: this.resultGap } : {}),
      ...(this.engaged ? { engaged: true } : {}),
      ...(this.absence ? { absence: structuredClone(this.absence) } : {}),
      ...(this.doing ? { doing: structuredClone(this.doing) } : {}),
      ...(this.seen.size ? { seen: [...this.seen] } : {}),
      ...(this.reading ? { reading: { ...this.reading } } : {}),
      ...(this.surface ? { surface: this.surface } : {}),
    };
  }

  importState(s: ActorState): void {
    this.history = structuredClone(s.history);
    this.listedMail = new Set(s.listedMail);
    this.readMail = new Set(s.readMail);
    this.discoveredMail = new Set(s.discoveredMail);
    this.lastBrowser = s.lastBrowser ? { ...s.lastBrowser } : null;
    this.lastWasBrowser = s.lastWasBrowser;
    this.lastResult = s.lastResult;
    this.lastGui = s.lastGui;
    this.steps = s.steps;
    this.consecutiveBlocked = s.consecutiveBlocked;
    this.dwell = { ...s.dwell };
    this.still = { ...s.still };
    this.repeat = { ...s.repeat };
    this.capped = s.capped;
    this.waited = s.waited;
    this.notes = [...s.notes];
    this.readMemory = (s.readMemory ?? []).map((e) => ({ ...e }));
    this.engaged = Boolean(s.engaged);
    this.nextCheck = s.nextCheck;
    this.resultGap = s.resultGap;
    this.lastRead = s.lastRead;
    this.resultOf = undefined;
    this.absence = s.absence ? structuredClone(s.absence) : null;
    this.doing = s.doing ? structuredClone(s.doing) : null;
    // 親の手番号は、この試行では使わない
    if (this.doing?.observed.resultOf) {
      delete this.doing.observed.resultOf;
      if (s.lastRead) this.doing.observed.carried = s.lastRead;
    }
    this.seen = new Set(s.seen);
    this.reading = s.reading ? { ...s.reading } : null;
    this.surface = s.surface;
  }

  /** 戻した直後、開いていたページを新しいブラウザーで開き直し、画面の一覧（ref）を今のものに揃える。 */
  async rehydrateBrowser(): Promise<{ url: string; ok: boolean } | null> {
    const lb = this.lastBrowser;
    if (!lb || !/^https?:/.test(lb.url)) return null;
    const r = await this.rpc.call("browser.goto", { url: lb.url, screenshot: false }, 60_000);
    if (!r.ok) return { url: lb.url, ok: false };
    const res = r.result as { url: string; title: string; snapshot: string };
    // 取りかかっていた手の番号も、同じ部品の新しい番号に直す
    const action = this.doing?.decision.action;
    if (action && "ref" in action && !action.type.startsWith("gui_")) {
      const label = (l: string) => l.replace(/\[ref=[^\]]*\]/, "").trim();
      const old = lb.snapshot.split("\n");
      const at = old.findIndex((l) => l.includes(`[ref=${action.ref}]`));
      const nth = old.slice(0, at).filter((l) => label(l) === label(old[at])).length;
      const now = at < 0 ? undefined : res.snapshot.split("\n").filter((l) => label(l) === label(old[at]))[nth];
      action.ref = /\[ref=([^\]]*)\]/.exec(now ?? "")?.[1] ?? action.ref;
    }
    this.lastBrowser = { url: res.url, title: res.title, snapshot: res.snapshot, omitted: r.result.omitted };
    return { url: res.url, ok: true };
  }

  /** Workstation のブラウザーが拾った出来事（HTTP エラー・JS エラー・対象外への移動など）を facts にする。手と手の間に起きた分は step を付けない。 */
  private recordEvents(events: WorkstationEvent[], step: number | undefined, now: number): void {
    for (const e of events) {
      const { ts, type, ...rest } = e;
      this.ctx.log.fact(now, type, { actor: this.id, step, browser_ts: ts, ...rest });
    }
  }
}
