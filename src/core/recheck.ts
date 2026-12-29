// 比較のための見直し。A か B のどちらかで見つかった課題のそれぞれについて、A と B の全部の試行に同じ聞き方で確かめ直す。
// - 評価役の挙げ忘れを「解消」「新規」と取り違えないために、一覧どうしではなく、試行ごとの確かめの数で比べる。
// - 見直し役には、どの試行が A か B か・どちらで課題が見つかったかを渡さない。
// - 起きうる場面まで進んでいない試行は、「起きなかった」に数えない。
// - 「起きた」は、記録にある事実の id を挙げたものだけ採る。
import { createHash } from "node:crypto";
import { z } from "zod";
import { retryNote, schemas } from "./judge-json.ts";
import { extractJson } from "./actions.ts";
import { type Cluster, type Finding, timelineWithScreens, renderTimeline, describeEnd, describeTarget } from "./judge.ts";
import type { LlmProvider } from "./llm.ts";
import type { WorldParts } from "./parts.ts";
import type { ActorStepRecord, FactBase } from "./records.ts";
import { ShownSchema, showsAsk, type Shown } from "./shows.ts";
import { readJson, readJsonl, type RecordStore } from "./store.ts";

export function describeIssue(sides: { cluster?: Cluster; findings: Finding[] }[]): string {
  const lines = sides.flatMap(({ cluster, findings }) =>
    findings.slice(0, 2).map((f) => `- ${f.signature || cluster?.title || f.title}${f.observed ? `。${f.observed}` : ""}`),
  );
  const fallback = sides.flatMap(({ cluster }) => (cluster ? [`- ${cluster.signatures?.join(" / ") || cluster.title}`] : []));
  // 事実の id は試行ごとに別の意味なので、書かない
  return [...new Set(lines.length ? lines : fallback)].map((l) => l.replace(/(事実\s*)?\bf\d{3,}\b/g, "（記録の事実）").slice(0, 400)).join("\n");
}

export interface RecheckIssue {
  /** 呼び出し側の名前（見直し役には渡さない）。 */
  key: string;
  title: string;
  /** 何が起きる課題か（画面・操作・起きたこと）。 */
  description: string;
}

/** occurred=起きた / not_occurred=場面まで進んだが起きなかった / not_reached=場面まで進んでいない / unknown=確かめられなかった。 */
export type CheckResult = "occurred" | "not_occurred" | "not_reached" | "unknown";

export interface IssueCheck {
  key: string;
  result: CheckResult;
  /** 起きたことを示す事実。起きなかった回では、比べた仕事を示す事実。 */
  facts: string[];
  reason: string;
  /** 場面まで進んだ回で、課題の題のうち、この記録では本当でない所。無ければ付けない。 */
  differs?: string;
  /** 起きた回で、課題の題が言うことを示す文。 */
  shows?: Shown[];
}

export interface TrialRecheck {
  results: IssueCheck[];
  llm: { calls: number; cost_usd: number; wall_ms: number; error?: string };
}

const SYSTEM = `あなたは業務ソフトの使いやすさを調べる記録の確かめ係です。ある職場で人がソフトを使って仕事をした記録 1 回分と、
別に挙がっている「課題」の一覧を受け取ります。一覧の課題が、この記録で実際に起きたかを 1 件ずつ確かめます。
一覧は別の記録から挙がったものも含みます。この記録では起きていないこと・場面まで進んでいないことも普通にあります。

1 件ごとに、次の順で決めます。
1. reached: この記録で、その課題が起きうる場面まで進んだか（その画面を開いた・その操作をした・その状況になった）。
   進んでいなければ false。課題を避けて別の道を通り、その場面に一度も出会わなかったときも false。
2. differs: 場面まで進んだとき、課題の見出し（id の後の 1 文）を言葉ごとに記録と比べ、この記録では本当でない所を全部書く。
   誰が・何を・どこに・いつ・いくつ・何をしなかった、のどれか 1 つでも記録と違えば書く（「見出しの言葉」: この記録ではどうだったか）。
   見出しの全部がこの記録でもそのまま本当なら空文字 ""。説明の文との違いは書かない。
3. occurred: differs の所をこの記録のとおりに言い直しても、同じ仕事に、同じ原因の困りごとが残るか。残るなら、人・時刻・日付・数・書き方が違っても true。
   直しが同じで済むかで見分ける。原因や起きたことが違うもの・その困りごとが起きずに済んだものは false。本人の考え（主観）だけでは起きたことにしない。
- facts: occurred が true ならそれを示す事実の id を 1 つ以上、false でも reached が true なら比べた仕事を示す事実の id を挙げる（手の見出しの「事実 f…」も使える）。起きたことを示す事実を挙げられないなら occurred は false。
- shows: occurred が true のとき、differs の所をこの記録のとおりに言い直した${showsAsk("見出し")}

答えは JSON だけ（前後に説明を書かない）。一覧の全部の id に 1 件ずつ答える:
{"results":[{"id":"p1","reached":true,"differs":"","occurred":true,"facts":["f0042"],"reason":"この記録で起きたことを短く","shows":[{"fact":"f0012","quote":"…","key":"…"},{"fact":"f0042","quote":"","lacks":"…"}]}]}`;

const AnswerSchema = z.object({
  id: z.string(),
  reached: z.boolean(),
  occurred: z.boolean(),
  facts: z.array(z.string()).default([]),
  reason: z.string().default(""),
  differs: z.string().optional(),
  shows: z.array(ShownSchema).optional().catch(undefined),
});

/** 1 回の呼び出しで確かめる課題の数。 */
const PER_CALL = 10;

/** 並び順から、どちらの側で見つかった課題かが分からないように、中身で決まる順にする。 */
const blindOrder = (issues: RecheckIssue[]) =>
  [...issues].sort((a, b) => {
    const h = (x: RecheckIssue) => createHash("sha1").update(`${x.title}\n${x.description}`).digest("hex");
    return h(a).localeCompare(h(b));
  });

/** 1 試行の記録で、課題の一覧を確かめる。 */
export async function recheckTrial(store: RecordStore, issues: RecheckIssue[], llm: LlmProvider, parts: WorldParts, batchSize = PER_CALL): Promise<TrialRecheck> {
  const facts = readJsonl<FactBase>(store, "facts.jsonl");
  const steps = readJsonl<ActorStepRecord>(store, "actors.jsonl");
  const meta: any = readJson(store, "run_meta.json") ?? {};
  const world: any = readJson(store, "resolved_world.json")?.world ?? null;
  const people = (world?.actors ?? []).map((a: any) => `- ${a.id}: ${a.name}（${a.role}）目的: ${a.goal}`).join("\n");
  const factIds = new Set(facts.map((f) => f.id));
  const head = `## 対象のソフトと道具
${describeTarget(world, parts)}

## 職場の人
${people}

## 終わり方
${describeEnd(meta.stop_reason)}

## 記録（時刻順）
${renderTimeline(timelineWithScreens(store, world, parts, facts, steps).rows).text}`;
  const usage: TrialRecheck["llm"] = { calls: 0, cost_usd: 0, wall_ms: 0 };
  const done = new Map<string, IssueCheck>();
  const ordered = blindOrder(issues);
  for (let from = 0; from < ordered.length; from += batchSize) {
    let open = ordered.slice(from, from + batchSize).map((issue, i) => ({ id: `p${from + i + 1}`, issue }));
    let note = "", broken = "";
    for (let attempt = 0; attempt < 2 && open.length; attempt++) {
      const list = open.map((o) => `### ${o.id}: ${o.issue.title}\n${o.issue.description}`).join("\n\n");
      const r = await llm.complete({ actorId: "recheck", responseSchema: schemas.recheck, system: SYSTEM, prompt: `${head}\n\n## 確かめる課題\n${list}\n\nきまりどおりの JSON で答えてください。${note}` });
      usage.calls++;
      usage.cost_usd += r.costUsd;
      usage.wall_ms += r.wallMs;
      let raw: any = null;
      try {
        if (r.error) throw new Error(r.error);
        raw = extractJson(r.text);
        broken = "";
      } catch (e) {
        broken = (e as Error).message;
        note = retryNote(r.text, e);
        continue;
      }
      for (const item of (Array.isArray(raw?.results) ? raw.results : []) as unknown[]) {
        const p = AnswerSchema.safeParse(item);
        if (!p.success) continue;
        const target = open.find((o) => o.id === p.data.id);
        if (!target) continue;
        const good = p.data.facts.filter((id) => factIds.has(id));
        if (p.data.occurred && (!p.data.reached || !good.length || p.data.differs === undefined)) continue;
        done.set(target.issue.key, {
          key: target.issue.key,
          result: p.data.occurred ? "occurred" : p.data.reached ? "not_occurred" : "not_reached",
          facts: p.data.reached ? good : [],
          reason: p.data.reason,
          ...(p.data.reached && p.data.differs?.trim() ? { differs: p.data.differs.trim() } : {}),
          ...(p.data.occurred && p.data.shows?.length ? { shows: p.data.shows } : {}),
        });
      }
      open = open.filter((o) => !done.has(o.issue.key));
      if (open.length) note = `\n（前の答えは、${open.map((o) => o.id).join("・")} が欠けていたか、起きたとしながら記録にある事実の id か differs がありませんでした）`;
    }
    if (broken) usage.error = broken;
  }
  usage.cost_usd = Math.round(usage.cost_usd * 1e5) / 1e5;
  return { results: issues.map((i) => done.get(i.key) ?? { key: i.key, result: "unknown", facts: [], reason: usage.error ?? "答えが揃わなかった" }), llm: usage };
}

export interface IssueCounts {
  /** 試行の数。 */
  trials: number;
  /** 起きた回。 */
  k: number;
  /** 起きうる場面まで進んだ回（判定の分母）。 */
  reached: number;
  not_reached: number;
  unknown: number;
}

export function countChecks(rechecks: TrialRecheck[], key: string): IssueCounts {
  const c: IssueCounts = { trials: rechecks.length, k: 0, reached: 0, not_reached: 0, unknown: 0 };
  for (const t of rechecks) {
    const r = t.results.find((x) => x.key === key)?.result ?? "unknown";
    if (r === "occurred") c.k++;
    if (r === "occurred" || r === "not_occurred") c.reached++;
    else if (r === "not_reached") c.not_reached++;
    else c.unknown++;
  }
  return c;
}
