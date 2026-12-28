// 組み込みの口の型。ここと src/index.ts が、外から使ってよい形。
// 中核の型（zod から作るもの）はそのまま出さず、書く形を手で並べる（中を作り変えても、使う側の型は変わらない）。
import type { CustomAction } from "../core/actions.ts";
import type { PaceOverride } from "../core/pace.ts";
import type { Condition } from "../core/schema.ts";
import type { Model } from "./models.ts";

export type { ActionContext, ActionOutcome, AppEvent, CustomAction, ParamSpec } from "../core/actions.ts";
export type { Condition, MailPattern, MessagePattern } from "../core/schema.ts";

export type Level = "low" | "mid" | "high";

/** 世界の人。`worlds/*.yaml` の actors と同じ形。 */
export interface PersonDefinition {
  id: string;
  name: string;
  role: string;
  goal: string;
  constraints?: string[];
  initial_knowledge?: string[];
  tool_proficiency: { browser: Level; files: Level; mail: Level };
  workstation: string;
  /** reactive: 知らせや声かけが届くまで動かない（返事をするだけの人）。 */
  app_check_minutes?: number;
  behavior?: "active" | "reactive";
  /** この人だけの速さ（読む・打つなど）。world の pace より先に見る。 */
  pace?: PaceOverride;
}

/** 世界。`worlds/*.yaml` と同じ形。短く書くなら office()。 */
export interface WorldDefinition {
  name: string;
  description?: string;
  infrastructure: {
    services: Record<string, { kind: string; [key: string]: unknown }>;
    workstations: Record<string, { kind?: "browser" | "desktop"; location: string; mail: string }>;
  };
  actors: PersonDefinition[];
  /** 人の速さの上書き。省くと、公表された測定の値。 */
  pace?: PaceOverride;
  work_time?: { name: string; when: Condition; minutes: number; people?: string[] }[];
  topology: {
    locations: { id: string; name: string; description?: string }[];
    access?: { from: string; to: string }[];
  };
}

/** シナリオ。`scenarios/*.yaml` と同じ形。 */
export interface ScenarioDefinition {
  name: string;
  description?: string;
  /** 世界の日付 "YYYY-MM-DD"（仮想時計が始まる日）。省くと決まった月曜。 */
  date?: string;
  /** 仮想の時刻 "HH:MM"。 */
  start: string;
  stop: { at: string; when?: Condition };
  /** 目的を達したかを見る名前つきの条件。 */
  goals?: { name: string; when: Condition }[];
  /** 世界に起こす出来事。at（時刻）か when（条件）のどちらかを書く。組み込みの口では mail・file・absence・return・request_burst・rule_change が起こせる。 */
  events?: { id: string; type?: "deploy" | "external" | "state_change"; at?: string; when?: Condition; action: { kind: string; [key: string]: unknown } }[];
  limits?: { max_llm_calls?: number; max_wall_minutes?: number; max_steps_per_actor?: number; max_cost_usd?: number };
}

/** 組み込むアプリ。試行ごとに作り直すので、状態はこの中に持つ。 */
export interface AppDefinition {
  /** 評価役に渡す、アプリの説明（何のためのアプリで、どういう決まりがあるかは書かない方がよい）。 */
  description?: string;
  actions: CustomAction[];
}

export interface Limits {
  /** この simulate 全体（全試行と評価役）の費用の上限。Model が costUsd を返すときだけ効く。 */
  maxCostUsd?: number;
  /** 1 試行の費用の上限。省くと scenario の limits（既定 3）。 */
  maxCostUsdPerTrial?: number;
  /** 1 試行で人物の AI を呼ぶ回数の上限（既定 150）。 */
  maxModelCalls?: number;
  /** 1 人の手の数の上限（既定 80）。 */
  maxStepsPerPerson?: number;
  /** 1 試行の実時間の上限（分。既定 45）。全体の時間は signal に AbortSignal.timeout() を渡す。 */
  maxWallMinutes?: number;
}

export type Progress =
  | { type: "trial_started"; trial: number }
  | { type: "step"; trial: number; time: string; actor: string; action: string; ok: boolean }
  | { type: "goal_reached"; trial: number; time: string; goal: string }
  | { type: "trial_finished"; trial: number; stopReason: string; costUsd: number }
  | { type: "judging" };

export interface SimulateOptions {
  world: WorldDefinition;
  scenario: ScenarioDefinition;
  /** アプリの手。試行ごとに呼ぶ。 */
  app?: () => AppDefinition | Promise<AppDefinition>;
  /** 初めからあるファイル（絶対パス → 中身）。共有フォルダーは SHARED_DIR の下。 */
  files?: Record<string, string>;
  /** 人物の AI。 */
  model: Model;
  /** 課題を見つける評価役の AI。省くと model。false なら課題を調べない。 */
  judge?: Model | false;
  /** 試行の回数（既定 1）。 */
  trials?: number;
  /** 同時に流す試行の数（既定は試行の回数と 4 の小さい方）。 */
  concurrency?: number;
  limits?: Limits;
  /** 中止の合図。進行中の手が終わった所で止めて、status: "aborted" の結果を返す。 */
  signal?: AbortSignal;
  /** 進み具合。ここで投げた誤りは無視する。 */
  onProgress?: (progress: Progress) => void;
}

export interface TimelineEntry {
  /** 仮想の時刻 "HH:MM"。 */
  time: string;
  actor: string;
  action: string;
  /** 操作の返事（長ければ切る）。 */
  result: string;
  ok: boolean;
  thought: string;
}

export interface TrialResult {
  trial: number;
  /** stop_condition / time_limit / all_finished / aborted / limit:… など。 */
  stopReason: string;
  /** 終わりの条件（scenario.stop.when）まで進んだか。目的を達したかは goals で見る。 */
  completed: boolean;
  goals: { name: string; reached: boolean; atMinutes: number | null }[];
  timeline: TimelineEntry[];
  costUsd: number;
}

export interface Issue {
  title: string;
  cause: "app_ux" | "system_error" | "work_process";
  severity: "high" | "medium" | "low";
  /** 起きた試行の数 / 場面に進み判定できた試行の数。 */
  reached: number;
  trials: number;
  notReached?: number;
  unknown?: number;
  rechecks?: { trial: number; result: string; facts: string[]; reason: string }[];
  rate: number;
  examples: {
    trial: number;
    actor: string;
    time: string;
    observed: string;
    impact: string;
    simulation?: "explained" | "possible" | "no";
    /** 評価役がこの事例で挙げた原因と改善案。 */
    rootCause?: string;
    /** 評価役が本文を訂正した場合の元の項目と理由。 */
    revision?: { before: Record<string, string>; reason: string };
    screenOnly?: boolean;
    quotes?: string[];
    fix?: string;
  }[];
}

export interface SimulationResult {
  /** finished: 最後まで / aborted: 中止された / limit: 費用か時間の上限で止まった試行がある。 */
  status: "finished" | "aborted" | "limit";
  goals: { name: string; reached: number; trials: number; rate: number }[];
  issues: Issue[];
  /** failed / skipped のときは、issues が空でも「課題が無い」ではない。 */
  judge: { status: "done" | "skipped" | "failed"; message?: string };
  trials: TrialResult[];
  /** 試行と評価役の費用の合計。 */
  costUsd: number;
  /** AI の口が返した誤り（重なりを除いて 5 件まで）。 */
  modelErrors: string[];
  /** 記録（`runs/<id>/` と同じ並び）。そのまま書き出せば、CLI の analyze・compare で読める。 */
  files: { path: string; content: string }[];
}

/**
 * 差があると言えるかは、回数のばらつきを踏まえて決める。1 回ずつでは、結果が違っても言えない（unclear）。
 * moreRuns は、今の割合のまま起き続けるとして、言い切るまでに片方あたりあと何回流すか（null は 100 回ずつでも言えない見込み）。
 * 割合に違いが無いときは無い。
 */
export interface Comparison {
  goals: {
    name: string;
    before: number | null;
    after: number | null;
    change: number | null;
    verdict: "better" | "worse" | "unclear";
    moreRuns?: number | null;
  }[];
  /** 課題の調べがそろっていなければ false（issues は空）。 */
  issuesCompared: boolean;
  issues: {
    /** resolved: 直った / reduced: 減った / unclear: まだ分からない・差があるとは言えない / increased: 増えた / new: 新しく起きた。 */
    status: "resolved" | "reduced" | "unclear" | "increased" | "new" | "scene_gone" | "scene_new";
    /** scene_new は前に未到達だった場面で発生した。以前からあった可能性がある。 */
    sceneNew?: { beforeKnown: number; afterKnown: number; p: number; note: string };
    /** scene_gone は未到達を含めた発生割合が下がった。仕事を終えたか note で確かめる。 */
    sceneGone?: { beforeKnown: number; afterKnown: number; p: number; note: string };
    title: string;
    cause: string;
    severity: string;
    /** 起きうる場面まで進んだ回のうち、起きた割合。 */
    beforeRate: number | null;
    afterRate: number | null;
    /** 上の割合の元の数。compare に model を渡さず、見直していないときは null。 */
    before: { happened: number; reached: number } | null;
    after: { happened: number; reached: number } | null;
    moreRuns?: number | null;
  }[];
  costUsd: number;
}
