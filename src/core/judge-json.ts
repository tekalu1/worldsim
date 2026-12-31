import { extractJson } from "./actions.ts";
import type { LlmProvider, LlmRequest, LlmResult } from "./llm.ts";

type Schema = Record<string, unknown>;
const str = { type: "string" }, int = { type: "integer" }, bool = { type: "boolean" };
const array = (items: Schema) => ({ type: "array", items });
const strings = array(str);
const object = (properties: Schema, required = Object.keys(properties)) =>
  ({ type: "object", properties, required, additionalProperties: false });
const body = { title: str, signature: str, observed: str, actor_view: str, root_cause: str, impact: str, fix: str, effect: str };
const finding = { ...body, cause: str, work_process_kind: str, actor: str, steps: array(int),
  evidence: object({ facts: strings, screenshots: strings, time: str }, ["facts"]), asks: array(object({ to: str, text: str })) };
const findingList = array(object(finding, ["title", "signature", "observed", "impact", "root_cause", "fix", "effect", "cause", "actor", "steps", "evidence", "asks"]));
const findings = object({ findings: findingList });
const shows = array(object({ fact: str, quote: str, key: str, lacks: str,
  undone: object({ who: str, did: { type: "string", enum: ["open", "send"] }, to: str, before: str, about: str }, ["who", "did", "to"]) }, ["fact", "quote"]));
const gone = array(object({ kind: { type: "string", enum: ["step", "again", "wait", "left"] }, step: int, also: str, part: str, first: int, start: str, end: str, fact: str }, ["kind"]));
/** 書いた物のうち、題が言う所（written-lines.ts）。 */
const wrote = array(object({ at: str, lines: strings, unsure: strings }, ["at", "lines"]));
/** 課題の前に埋める控え（judge.ts の WORK_CHECKS）。 */
const checks = object({
  rules: array(object({ rule: str, requires: str, actual: str, ok: bool })),
  handoffs: array(object({ what: str, times: str, missed: str })),
  knowledge: array(object({ what: str, holder: str, written: str, held_up: str })),
  repeated: array(object({ what: str, who: str, added: str })),
});

export const schemas: Record<string, Schema> = {
  judge: findings,
  "judge-work": object({ checks, findings: findingList }),
  "judge-screen": object({ findings: array(object({ step: int, quotes: strings, title: str, observed: str, root_cause: str, fix: str })) }),
  "judge-verify": object({ reviews: array(object({
    i: int, verdict: str, simulation_quote: str, simulation: { type: "string", enum: ["explained", "possible", "no"] }, reason: str, into: int, cause: str, work_process_kind: str,
    changes: object(body, []), gone, shows, parts: array(object({ ...finding, gone, shows }, ["title", "root_cause", "fix", "signature", "observed", "impact"])),
  }, ["i", "verdict", "simulation"])) }),
  "judge-visual": object({ decision: str, reason: str, screen: str, element: str }),
  "judge-cluster": object({ clusters: array(object({ title: str, members: strings })) }),
  recheck: object({ results: array(object({ id: str, reached: bool, parts: array(object({ say: str, who: str, facts: strings, words: str, lack: str, ok: bool })), occurred: bool, facts: strings, reason: str, told: array(object({ no: int, did: array(object({ act: str, facts: strings })), seen: str, ok: bool })), shows, wrote }, ["id", "reached", "parts", "occurred", "facts", "reason"])) }),
  "judge-title": object({ titles: array(object({ id: str, common: str, title: str, parts: strings, text: str, asks: strings, trials: array(object({ trial: int, checks: array(object({ no: int, words: str, lack: str, ok: bool })), reason: str, holds: bool, wrote }, ["trial", "checks", "reason", "holds"])) }, ["id", "common", "title", "parts", "trials"])) }),
  compare: object({ pairs: array(object({ a: str, b: str, reason: str })) }),
};

export function retryNote(text: string, error: unknown) {
  const pos = /position (\d+)/.exec(String(error));
  const start = Math.max(0, text.indexOf("{"));
  const at = pos ? start + Number(pos[1]) : text.length;
  const excerpt = JSON.stringify(text.slice(Math.max(0, at - 55), at + 55));
  return `\n前の答えは JSON として読めませんでした。壊れた箇所の付近（資料）: ${excerpt}\n引用には「」を使い、区切りと閉じ括弧を確認して、短い JSON 全体を返してください。`;
}

/** 独自の再試行がない段用。費用には失敗した返事も含める。 */
export async function askJson(llm: LlmProvider, req: LlmRequest, account: (r: LlmResult) => void) {
  const request = { ...req, responseSchema: schemas[req.actorId] };
  const r = await llm.complete(request);
  account(r);
  if (r.error) return r;
  try {
    extractJson(r.text);
    return r;
  } catch (e) {
    const retry = await llm.complete({ ...request, prompt: req.prompt + retryNote(r.text, e) });
    account(retry);
    return retry;
  }
}

/** 聞き直しても、使える返事が得られなかった。 */
export class NoAnswerError extends Error {}

/** 返事の中身まで確かめる段用。呼び出しの失敗と、read が投げた返事は、同じ文面で聞き直す。 */
export async function askChecked<T>(llm: LlmProvider, req: LlmRequest, account: (r: LlmResult) => void, read: (json: any) => T | Promise<T>, tries = 4): Promise<T> {
  let why = "";
  for (let i = 0; i < tries; i++) {
    const r = await llm.complete(req);
    account(r);
    try {
      if (r.error) throw new Error(r.error);
      return await read(extractJson(r.text));
    } catch (e) {
      why = (e as Error).message;
    }
  }
  throw new NoAnswerError(`${tries} 回聞いても、使える返事がありません: ${why}`);
}
