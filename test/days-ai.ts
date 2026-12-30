// 仕事の種類が多い資料の読み取り・組み立てに、決まった返事をする AI の代役。
import { zeroUsage, type LlmProvider, type LlmRequest } from "../src/core/llm.ts";
import { weekdayOf } from "../src/core/schema.ts";

export function candidateDate(prompt: string) {
  const at = /模擬する日の候補は (\d{4}-\d{2}-\d{2})/.exec(prompt)![1];
  return { at, weekday: weekdayOf(at) };
}

const guess = { from: [], guess: "例として置いた" };
export const WORKS = Array.from({ length: 8 }, (_, i) => `届いた用件${i + 1}に返事をする`);

/** 用件 1 つが 1 つの仕事になる職場。skip の文は、仕事に分ける返事から何度でも漏らす。other の決まりは一覧に無い仕事、split の決まりは混ざった仕事のことを言っている。build は、組み立ての返事の書き替え。 */
export function fake(o: { skip?: string; cannot?: string[]; rules?: string[]; other?: string; split?: string; build?: (d: any, day: number, prompt: string) => void } = {}, works = WORKS): LlmProvider & { seen: LlmRequest[] } {
  const seen: LlmRequest[] = [];
  let day = 0;
  const answer = (req: LlmRequest): object => {
    const p = req.prompt;
    if (req.actorId === "intake-read") return { type: "file", use: "inside", about: "own", date: null, names: [], claims: !p.includes(works[0]) ? [] : [...works.map((w) => ({ kind: "task", text: w, quotes: [w] })), { kind: "rule", text: "返事は当日中", quotes: ["返事は当日中にする。"] }, ...(o.rules ?? []).map((x) => ({ kind: "rule", text: x, quotes: [x] }))] };
    if (req.actorId === "intake-said") return { answers: [...p.matchAll(/^資料 [0-9a-f]+: 組 (\d+)$/gm)].map((m) => ({ i: Number(m[1]), ok: true })) };
    if (req.actorId === "intake-jobs") {
      const asked = [...p.matchAll(/^(s\d+\.\d+) (.*)$/gm)].filter((m) => (works.includes(m[2]) || m[2] === o.other) && m[2] !== o.skip);
      return { jobs: asked.map((m, i) => ({ id: `n${i + 1}`, name: m[2], who: ["受付"] })), of: asked.map((m, i) => ({ claim: m[1], job: `n${i + 1}` })) };
    }
    if (req.actorId === "intake-sort") return { of: [...p.matchAll(/^(s\d+\.\d+) (.*)$/gm)].map((m) => ({ claim: m[1], jobs: m[2] === o.other ? ["other", "j1"] : ["j2", "j99"] })) };
    if (req.actorId === "intake-split") return { jobs: [...p.matchAll(/^(s\d+\.\d+) (.*)$/gm)].filter((m) => m[2] === o.split).flatMap((m) => ["取り出した仕事", "取り出した別の仕事", "取り出したお仕事"].map((name) => ({ from: "j2", name, who: [], claims: [m[1], "s9.9"] }))) };
    if (req.actorId === "intake-same") return { same: [[...p.matchAll(/^(j\d+) (取り出した仕事|取り出したお仕事)$/gm)].map((m) => m[1]), ["j98", "j99"]] };
    if (req.actorId === "intake-build") {
      if (!p.includes("前の返事は使えませんでした")) day++;
      const today = [...(/今日の仕事\n([\s\S]*?)\n終わり/.exec(p)![1]).matchAll(/^(j\d+) (.*?)(?:（[^）]*）)*: ([^\n]*)$/gm)].filter((m) => !o.cannot?.includes(m[1]));
      const from = { from: today[0][3].trim().split(" "), guess: "" };
      const person = (id: string, name: string, goal: string) => ({ id, name, role: "受付", org: "", ...guess, goal: { text: goal, ...from }, waits: true, knows: [] });
      const d = {
        name: "受付の職場", place: { name: "事務室", ...guess }, date: { ...candidateDate(p), ...guess }, start: { at: "09:00", ...guess }, stop: { at: "11:00", ...guess },
        people: [person("ishida", "石田", `${day} 日目の用件が届いたら、返事をする`), day === 1 ? person("aoki", "青木", "石田を手伝う") : person("ueno", "上野", "新しい用件を受ける")],
        files: day === 1 ? [] : [{ path: `控え${day}.md`, content: "空", ...guess }],
        events: [{ kind: "mail", time: { at: "09:10", ...guess }, sender: "kyaku", sender_name: "お客さん", sender_org: "guest", to: ["ishida"], subject: `${day} 日目の用件`, body: "お願いします。", ...from }],
        jobs: (o.cannot ?? []).map((id) => ({ id, cannot: "体を使う作業" })),
        tasks: today.map((m) => ({ job: m[1], name: m[2], done: { sender: "ishida", to: "kyaku", words: [m[2]] }, from: m[3].trim().split(" "), guess: "" })),
        cannot: [], conflicts: [],
      };
      o.build?.(d, day, p);
      return d;
    }
    if (req.actorId.startsWith("judge-verify")) return { reviews: [] };
    if (req.actorId.startsWith("judge")) return req.actorId === "judge-cluster" ? { clusters: [] } : { findings: [] };
    if (req.actorId.startsWith("burden")) return { burdens: [] };
    if (req.actorId === "intake-placement") return { violations: [] };
    if (req.actorId === "intake-match") return { matches: [] };
    return { thought: "", action: { type: "finish" } };
  };
  return { name: "fake", seen, complete: async (req) => {
    seen.push({ ...req, prompt: req.prompt });
    return { text: JSON.stringify(answer(req)), usage: zeroUsage(), costUsd: 0, wallMs: 0 };
  } } as LlmProvider & { seen: LlmRequest[] };
}
