// Actor が選べる 1 手。LLM は JSON で返し、ここで検証してから Driver に渡す。
import { z } from "zod";

export const ActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("goto"), url: z.string().min(1) }),
  z.object({ type: z.literal("click"), ref: z.string().min(1) }),
  z.object({ type: z.literal("fill"), ref: z.string().min(1), text: z.string() }),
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

export type Action = z.infer<typeof ActionSchema>;

export const isBrowserAction = (a: Action): boolean => ["goto", "click", "fill", "press", "look"].includes(a.type);
export const isGuiAction = (a: Action): boolean => a.type.startsWith("gui_");

/** 1 手が仮想時間で何ミリ秒かかるか（論理的な所要時間。LLM の待ちは入れない）。 */
export function durationMs(a: Action): number {
  const s = 1000;
  switch (a.type) {
    case "goto": return 8 * s;
    case "click": return 3 * s;
    case "fill": return 6 * s + Math.min(a.text.length * 80, 120 * s);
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

export function parseDecision(text: string): { ok: true; decision: Decision } | { ok: false; reason: "parse" | "schema"; message: string } {
  let raw: any;
  try {
    raw = extractJson(text);
  } catch (e) {
    return { ok: false, reason: "parse", message: (e as Error).message };
  }
  const act = ActionSchema.safeParse(raw?.action);
  if (!act.success) {
    return { ok: false, reason: "schema", message: act.error.issues.map((i) => `${i.path.join(".") || "action"}: ${i.message}`).join("; ").slice(0, 300) };
  }
  return { ok: true, decision: { thought: typeof raw.thought === "string" ? raw.thought : "", action: act.data } };
}
