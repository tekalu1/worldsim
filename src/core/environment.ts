// 実行環境の口。中核の繰り返し（run.ts）と人物の 1 手（actor.ts）は、この形だけを知る。
// 実装: メモリの上で動くもの（memory-env.ts）と、コンテナで立てるもの（中核の外の src/infra/）。
import type { ActorRuntime, ActorState } from "./actor.ts";
import type { RunMeta } from "./analyze.ts";
import type { EngineNext, EngineSnapshot, StopReason } from "./engine.ts";
import type { RunLog } from "./records.ts";
import type { Limits, Scenario, ScenarioEvent, World } from "./schema.ts";

/** 世界の中の共有フォルダー。条件と成果物は、ここからのパスで見る。 */
export const SHARED_DIR = "/mnt/shared";

/** 人の端末の中で起きた事実（画面の遷移・通信の失敗など）。 */
export interface WorkstationEvent {
  ts: string;
  type: string;
  [k: string]: unknown;
}

export interface WorkstationResponse<T = any> {
  ok: boolean;
  result?: T;
  error?: { code: string; message: string; detail?: string };
  events: WorkstationEvent[];
  /** 端末の中での処理時間。 */
  ms: number;
  /** 呼んだ側から見た往復時間。 */
  rtt: number;
}

/**
 * 人の端末の操作の口。op は browser.*（画面）・gui.*（デスクトップ）・fs.*（ファイル）・mail.*（受信と送信）・sys.files_list。
 * 使える op は端末の型（World の workstations）で決まる。
 */
export interface WorkstationPort {
  call<T = any>(op: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<WorkstationResponse<T>>;
}

export interface MailSummary {
  id: string;
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  /** 届いた実時刻（ISO）。 */
  created: string;
}

export interface OutgoingMail {
  from: string;
  from_name?: string;
  to: string[];
  subject: string;
  body: string;
}

export interface Counters {
  llmCalls: number;
  costUsd: number;
  step: number;
  llmWallMs: number;
}

/** 途中の状態。控えを取る環境が、世界の外の分（時計・人物の記憶・出来事の予定）を残すのに使う。 */
export interface RunSnapshot {
  engine: EngineSnapshot;
  actors: Record<string, ActorState>;
  heard: Record<string, unknown>;
  baselineFiles: string[];
  firedEvents: string[];
  pendingEvents: string[];
  counters: { llm_calls: number; cost_usd: number; steps: number };
}

/** 途中から始めるときの状態（控えを戻した環境と組で使う）。 */
export interface ResumeState {
  startMs: number;
  /** 分岐元の世界の日付。分岐の先でも同じ日付で続ける（分岐元に日付の記録が無ければ省く）。 */
  date?: string;
  baselineFiles: string[];
  firedEvents: string[];
  /** これから時刻で起こす出来事と、条件を待つ出来事。 */
  timedEvents: ScenarioEvent[];
  pendingEvents: ScenarioEvent[];
  actors: Record<string, ActorState>;
  engineActors: EngineSnapshot["actors"];
  /** 同じ時刻に動く人の順番。 */
  actorOrder: string[];
  heard: Record<string, any>;
}

/** 実行環境から見た、走っている Run。 */
export interface RunHandle {
  readonly runId: string;
  readonly trial: number | null;
  readonly world: World;
  readonly scenario: Scenario;
  readonly startMs: number;
  readonly log: RunLog;
  readonly counters: Counters;
  readonly limits: Limits;
  readonly actors: readonly ActorRuntime[];
  now(): number;
  wake(actorId: string, at?: number, opts?: { onlyWaiting?: boolean }): void;
  /** wait で待っている人か（終えた人・手の途中の人は違う）。 */
  isWaiting(actorId: string): boolean;
  /** settle の中で、次の予定を越えない所まで世界の時計を進める。 */
  passTo(at: number): Promise<void>;
  snapshot(): RunSnapshot;
  say(message: string): void;
}

/** 出来事を起こした結果。ok・error のほかの項目は、事実 event_fired にそのまま残る。 */
export interface FireResult {
  ok: boolean;
  error?: string;
  [k: string]: unknown;
}

export interface Environment {
  /** false なら、人物の操作の一覧にブラウザーを出さない（省くと出す）。 */
  readonly hasBrowser?: boolean;
  /** mail と file のほかに、fire で起こせる出来事の種類。無い種類を使う Scenario は、始める前に誤りになる。 */
  readonly eventKinds: ReadonlySet<string>;

  /** 立てる。 */
  start(run: RunHandle): Promise<void>;
  /** 開始日の午前 0 時からの経過ミリ秒。開始時は start で受け取る。 */
  setTime?(now: number): Promise<void>;
  /** 本文の {{service.<id>.url}} を置き換える URL（世界の中から見えるもの）。start の後に呼ぶ。 */
  serviceUrls(): Record<string, string>;
  /** 人の操作を実行する口。起きた事実は、応答の events で返る。 */
  workstation(workstationId: string): WorkstationPort;

  /** 出来事を起こす: メールを届ける。 */
  deliverMail(mail: OutgoingMail): Promise<{ ok: boolean; error?: string; id?: string }>;
  /** 出来事を起こす: eventKinds の種類。 */
  fire(event: ScenarioEvent, run: RunHandle): Promise<FireResult>;

  /** 条件の判定に要る中身: 世界の中の全部のメール。 */
  mails(): Promise<MailSummary[]>;
  /** メールの本文。読めなければ undefined（次の判定でもう一度呼ばれる）。 */
  mailBody(id: string): Promise<string | undefined>;
  /** dir の下のファイル。 */
  files(dir: string): Promise<{ path: string; size: number }[]>;

  /** 記録の最初の事実（run_started）に添える項目。 */
  facts?(): Record<string, unknown>;
  /** 立てた後、出来事と人物を積む前。世界の側で返事をする仕組みを始める。 */
  attach?(run: RunHandle): Promise<void>;
  /** 出来事と人物を積んだ後、時計を回す前。 */
  afterSetup?(run: RunHandle): Promise<void>;
  /** 人が画面を操作した。 */
  onBrowserAction?(actorId: string): void;
  /**
   * 時計を now から next へ進める前に、世界の側の返事や処理を待つ。next は次に飛ぶ先（予定が無ければ Infinity）。
   * 待ったら true（予定が変わったか、時計が進んだかもしれない）。もう一度呼ばれる。
   */
  settle?(now: number, next: number): Promise<boolean>;
  /** 世界が静止した所（控えを取る）。"again" はもう一度、null は続ける、ほかの文字列はその理由で止める。 */
  atRest?(run: RunHandle, now: number, next: EngineNext | null): Promise<StopReason | "again" | null>;
  /** 出来事を起こした。 */
  onFired?(eventId: string): void;
  /** 時計が止まった後、run_finished を書く前。 */
  finishing?(run: RunHandle, now: number): void;
  /** 片付ける前に、成果物を置き場に写す。 */
  collect?(run: RunHandle, baseline: ReadonlySet<string>): Promise<void>;
  /** run_meta に残す、この環境の項目。stop の後に呼ぶ。 */
  meta?(): Partial<RunMeta>;
  /** 片付ける。start が途中で失敗した後にも呼ぶ。 */
  stop(): Promise<void>;
}
