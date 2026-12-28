// Actor が選べる 1 手。LLM は JSON で返し、ここで検証してから Driver に渡す。
import { z } from "zod";

export const ActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("goto"), url: z.string().min(1) }),
  z.object({ type: z.literal("click"), ref: z.string().min(1) }),
  z.object({ type: z.literal("fill"), ref: z.string().min(1), text: z.string() }),
  /** 選択の一覧から項目を選ぶ（option は項目の文字。複数選べる一覧は配列）。 */
  z.object({ type: z.literal("select"), ref: z.string().min(1), option: z.union([z.string(), z.array(z.string()).min(1)]) }),
  z.object({ type: z.literal("press"), key: z.string().min(1) }),
  z.object({ type: z.literal("look") }),
  // デスクトップ付き Workstation の GUI（LibreOffice など）。ref は gui_look の出力の番号。
  z.object({ type: z.literal("gui_open"), target: z.string().min(1) }),
  z.object({ type: z.literal("gui_windows") }),
  z.object({ type: z.literal("gui_look"), query: z.string().optional(), max_nodes: z.number().int().min(20).max(800).optional() }),
  z.object({ type: z.literal("gui_click"), ref: z.string().min(1) }),
  z.object({ type: z.literal("gui_type"), text: z.string() }),
  z.object({ type: z.literal("gui_key"), key: z.string().min(1) }),
  z.object({ type: z.literal("gui_save") }),
  z.object({ type: z.literal("gui_shot") }),
  z.object({ type: z.literal("ls"), path: z.string().default("~") }),
  z.object({ type: z.literal("read_file"), path: z.string().min(1) }),
  z.object({ type: z.literal("write_file"), path: z.string().min(1), content: z.string() }),
  z.object({ type: z.literal("copy_file"), src: z.string().min(1), dst: z.string().min(1) }),
  z.object({ type: z.literal("move_file"), src: z.string().min(1), dst: z.string().min(1) }),
  z.object({ type: z.literal("inbox") }),
  z.object({ type: z.literal("read_mail"), id: z.string().min(1) }),
  z.object({
    type: z.literal("send_mail"),
    to: z.union([z.string(), z.array(z.string())]),
    subject: z.string(),
    body: z.string(),
  }),
  z.object({ type: z.literal("say"), /** 話しかける相手の名前。部屋の全員に向けるなら省く。 */ to: z.string().optional(), text: z.string().min(1) }),
  /** 自分用のメモ（作業記憶）。書いたものは毎回の観察に出る。Actor が自分で書いて読むだけ（こちらからは何も書き足さない）。 */
  z.object({ type: z.literal("note"), text: z.string().min(1).max(1500) }),
  z.object({ type: z.literal("wait"), minutes: z.number().min(1).max(120).default(5) }),
  z.object({ type: z.literal("finish") }),
]);

/** 呼ぶ側が足した手を選んだもの。返事の {"type":"<手の名前>", ...引数} を、この形に直して記録する。 */
export interface AppCall {
  type: "app";
  name: string;
  args: Record<string, any>;
  seconds: number;
}

export type Action = z.infer<typeof ActionSchema> | AppCall;

// ---- 呼ぶ側が足す手（業務アプリの操作など）。中核は、その手が何をするかを知らない ----

export interface ParamSpec {
  type: "string" | "number" | "boolean";
  description?: string;
  /** string のときの選択肢。 */
  enum?: readonly string[];
  optional?: boolean;
}

/** 手の結果として起きた事実。記録の app_event になり、条件（目標）の app_event で見られる。 */
export interface AppEvent {
  /** 保存が確定した欄。to はこの変更を引き取る人の識別子。 */
  change?: { object: string; field: string; before?: string; after: string; to?: string; version?: string };
  name: string;
  data?: Record<string, string | number | boolean | null>;
}

export interface ActionContext {
  actor: { id: string; name: string };
  /** 仮想の時刻（HH:MM）。 */
  time: string;
  /** 操作開始の仮想日時（ミリ秒、Unix 時刻）。 */
  nowMs: number;
  /** 別の人に、アプリからの知らせのメールを送る（受け取った人は気づいて動く）。 */
  notify(personId: string, subject: string, body: string): Promise<void>;
  /** 呼ぶ側が中止すると立つ。 */
  signal?: AbortSignal;
}

/** 文字列だけなら「うまくいった」。ok: false は、アプリが断った（決まりに合わないなど）。 */
export type ActionOutcome = string | { ok?: boolean; message: string; events?: AppEvent[] };

export interface CustomAction {
  name: string;
  /** 人物に見せる、この手の説明。 */
  description: string;
  params?: Record<string, ParamSpec>;
  /** この手にかかる仮想の時間（秒）。省くと 30。 */
  seconds?: number | ((args: Record<string, any>) => number);
  /** この手を使える人の id。省くと全員。 */
  people?: readonly string[];
  run(args: Record<string, any>, ctx: ActionContext): ActionOutcome | Promise<ActionOutcome>;
}

const BUILT_IN_NAMES = new Set<string>(ActionSchema.options.map((o) => o.shape.type.value));

export function checkCustomActions(actions: readonly CustomAction[]): void {
  const seen = new Set<string>();
  for (const a of actions) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(a.name)) throw new Error(`手の名前は小文字英数と _（40 文字まで）: ${a.name}`);
    if (BUILT_IN_NAMES.has(a.name) || a.name === "app") throw new Error(`手の名前 ${a.name} は、もともとある手と重なる`);
    if (seen.has(a.name)) throw new Error(`手の名前 ${a.name} が重複`);
    if ("type" in (a.params ?? {})) throw new Error(`手 ${a.name}: 引数の名前に type は使えない`);
    seen.add(a.name);
  }
}

function paramSchema(p: ParamSpec): z.ZodType {
  // LLM は数や真偽値を文字列で返すことがある
  const base =
    p.type === "number"
      ? z.union([z.number(), z.string().regex(/^\s*-?\d+(\.\d+)?\s*$/, "数で書く").transform(Number)])
      : p.type === "boolean"
        ? z.union([z.boolean(), z.enum(["true", "false"]).transform((v) => v === "true")])
        : p.enum?.length
          ? z.enum(p.enum as [string, ...string[]])
          : z.string();
  return p.optional ? base.nullish().transform((v) => v ?? undefined) : base;
}

function parseAppCall(def: CustomAction, raw: unknown): { ok: true; call: AppCall } | { ok: false; message: string } {
  const shape = Object.fromEntries(Object.entries(def.params ?? {}).map(([k, p]) => [k, paramSchema(p)]));
  const r = z.object(shape).safeParse(raw);
  if (!r.success) return { ok: false, message: r.error.issues.map((i) => `${i.path.join(".") || "action"}: ${i.message}`).join("; ").slice(0, 300) };
  const args = Object.fromEntries(Object.entries(r.data).filter(([, v]) => v !== undefined));
  const seconds = typeof def.seconds === "function" ? def.seconds(args) : (def.seconds ?? 30);
  return { ok: true, call: { type: "app", name: def.name, args, seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : 30 } };
}

export const isBrowserAction = (a: Action): boolean => ["goto", "click", "fill", "select", "press", "look"].includes(a.type);
export const isGuiAction = (a: Action): boolean => a.type.startsWith("gui_");

/** 1 手が仮想時間で何ミリ秒かかるか（論理的な所要時間。LLM の待ちは入れない）。 */
export function durationMs(a: Action): number {
  const s = 1000;
  switch (a.type) {
    case "goto": return 8 * s;
    case "click": return 3 * s;
    case "fill": return 6 * s + Math.min(a.text.length * 80, 120 * s);
    case "select": return 4 * s;
    case "press": return 2 * s;
    case "look": return 1 * s;
    case "gui_open": return 15 * s;
    case "gui_windows": return 4 * s;
    case "gui_look": return 5 * s;
    case "gui_click": return 3 * s;
    case "gui_type": return 4 * s + Math.min(a.text.length * 70, 90 * s);
    case "gui_key": return 2 * s;
    case "gui_save": return 10 * s;
    case "gui_shot": return 3 * s;
    case "ls": return 4 * s;
    case "read_file": return 15 * s;
    case "write_file": return 30 * s + Math.min(a.content.length * 50, 180 * s);
    case "copy_file": return 8 * s;
    case "move_file": return 8 * s;
    case "inbox": return 6 * s;
    case "read_mail": return 20 * s;
    case "send_mail": return 60 * s + Math.min(a.body.length * 50, 180 * s);
    case "say": return 8 * s;
    case "note": return 10 * s + Math.min(a.text.length * 40, 60 * s);
    case "wait": return a.minutes * 60 * s;
    case "finish": return 0;
    case "app": return a.seconds * s;
  }
}

/** 返事の文字列から最初の JSON オブジェクトを取り出す（コードフェンスや前置きを許す）。 */
export function extractJson(text: string): unknown {
  const t = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(t);
  const body = fence ? fence[1] : t;
  const start = body.indexOf("{");
  if (start < 0) throw new Error("JSON のオブジェクトが見つからない");
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < body.length; i++) {
    const c = body[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return JSON.parse(body.slice(start, i + 1));
    }
  }
  throw new Error("JSON のオブジェクトが閉じていない");
}

export interface Decision {
  thought: string;
  action: Action;
}

export function parseDecision(text: string, custom: readonly CustomAction[] = []): { ok: true; decision: Decision } | { ok: false; reason: "parse" | "schema"; message: string } {
  let raw: any;
  try {
    raw = extractJson(text);
  } catch (e) {
    return { ok: false, reason: "parse", message: (e as Error).message };
  }
  const thought = typeof raw?.thought === "string" ? raw.thought : "";
  const def = custom.find((c) => c.name === raw?.action?.type);
  if (def) {
    const p = parseAppCall(def, raw.action);
    return p.ok ? { ok: true, decision: { thought, action: p.call } } : { ok: false, reason: "schema", message: p.message };
  }
  const act = ActionSchema.safeParse(raw?.action);
  if (!act.success) {
    return { ok: false, reason: "schema", message: act.error.issues.map((i) => `${i.path.join(".") || "action"}: ${i.message}`).join("; ").slice(0, 300) };
  }
  return { ok: true, decision: { thought, action: act.data } };
}
