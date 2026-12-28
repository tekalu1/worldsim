/** 画面と書き出しに出す課題。記録から組み立てる。時刻は仮想ミリ秒、長さは分。 */
/** 手間・疲れ・迷い・行き違い・アプリ（画面や動きのつまずき）。 */
export type IssueKind = "effort" | "strain" | "doubt" | "gap" | "app";
export type SizeOf = "copy" | "type" | "find" | "read" | "wait" | "away" | "interrupt" | "due" | "late" | "stretch" | "ways" | "unseen" | "asked" | "blocked";
export interface Doc { title: string; place: "file" | "mail" | "app"; fields: { name?: string; text: string }[] }
export interface Message { from: string; to: string; at: number; text: string; seen: number | null; place: "mail" | "voice" | "file" | "app"; ref: { trial: number; step?: number; facts: string[] } }
export type Evidence =
  | { type: "docs"; trial: number; actor: string; sources: Doc[]; outputs: { doc: Doc; min: number; act: "copy" | "type" | "find" }[]; times: number }
  | { type: "messages"; trial: number; people: string[]; list: (Message | { own: string; at: number; text: string; act: string })[]; wait_min?: number }
  | { type: "day"; trial: number; actor: string; from: number; to: number; span: { from: number; to: number } }
  | { type: "rule"; doc: string; clause: string }
  | { type: "screen"; trial: number; shots: string[] };
export interface Issue {
  id: string; kind: IssueKind; title: string;
  /** 困る人・仕事（用件の題）。 */
  actor: string | null; work: string | null;
  size: { of: SizeOf; value: number; unit: "min" | "min_per_day" | "times" | "ways" | null };
  evidence: Evidence | null;
  /** 次に現場で聞くこと。 */
  asks: { to: string; text: string }[];
  /** 起きた回・全部の回。 */
  trials: number[]; n: number;
  refs: { trial: number; steps: number[]; facts: string[] }[];
  /** 評価役のまとまりから来たもの。 */
  cluster?: string;
}
/** 決まりの文書と、迷いの結果。 */
export interface RuleView { doc: string; clauses: { id: string; text: string; words?: [number, number][]; level: 0 | 1 | 2 | 3; scene?: string; ways?: { text: string; who?: string }[]; asks?: { to: string; text: string }[] }[] }
/** 人ごとの 1 日の線（試行ごと）。 */
export interface DayView { trial: number; actor: string; acts: { from: number; to: number; act: "read" | "type" | "copy" | "think" | "operate" | "speak" | "wait" | "away" | "rest"; title: string | null; steps: number[] }[]; interrupts: number[]; dues: number[]; strain: { t: number; v: number }[] }
export interface IssueView { issues: Issue[]; rules: RuleView[]; days: DayView[] }
