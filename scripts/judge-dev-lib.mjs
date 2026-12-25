// 評価役の確かめ（npm run judge:dev）の部品。AI を呼ばない所をここに置き、npm test からも使う。
// 1 件は fixtures/judge-dev/<名前>.yaml。画面の無い小さな職場（メール・共有フォルダー・声）を、メモリの上の実行環境で流す。
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { evalCondition, mailOrderFromFacts, saysFromFacts } from "../dist/src/core/conditions.js";
import { MemoryEnvironment } from "../dist/src/core/memory-env.js";
import { createParts } from "../dist/src/core/parts.js";
import { runWorld } from "../dist/src/core/run.js";
import { parseClock } from "../dist/src/core/schema.js";
import { parseScenario, parseWorld } from "../dist/src/core/validate.js";

export const CASE_DIR = new URL("../fixtures/judge-dev/", import.meta.url);
const addr = (id) => (String(id).includes("@") ? String(id) : `${id}@office.example.test`);

export function caseNames(dir = CASE_DIR) {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => f.slice(0, -5))
    .sort();
}

/** 答え（problems・not_problems）は、ここで世界と分ける。world と scenario には入れない。 */
export function loadCase(name, dir = CASE_DIR) {
  const c = parse(fs.readFileSync(new URL(`${name}.yaml`, dir), "utf8"));
  const parts = createParts();
  const directory = `職場の人のメールアドレス: ${c.people.map((p) => `${p.name}（${p.role}）${addr(p.id)}`).join("、")}。共有フォルダーは /mnt/shared。`;
  // 同じ部屋に誰がいるかは、人なら知っている。渡さないと、声の届かない相手に話しかける無駄な手ばかりになる
  const roommates = (p) => {
    const here = c.people.filter((x) => x.room === p.room && x.id !== p.id).map((x) => x.name);
    return here.length ? `同じ部屋にいるのは${here.join("・")}。ほかの人とはメールでやり取りする。` : "この部屋にほかの人はいない。ほかの人とはメールでやり取りする。";
  };
  const world = parseWorld(
    {
      name,
      infrastructure: {
        services: {},
        workstations: Object.fromEntries(c.people.map((p) => [`pc-${p.id}`, { kind: "browser", apps: ["mail-cli"], location: p.room, mail: addr(p.id) }])),
      },
      actors: c.people.map((p) => ({
        id: p.id,
        name: p.name,
        role: p.role,
        goal: p.goal,
        behavior: p.behavior ?? "active",
        tool_proficiency: { browser: "mid", files: "mid", mail: "mid" },
        initial_knowledge: [directory, roommates(p), ...(p.knows ?? [])],
        workstation: `pc-${p.id}`,
      })),
      topology: { locations: Object.entries(c.rooms).map(([id, n]) => ({ id, name: n })) },
    },
    parts,
  );
  const scenario = parseScenario(
    {
      name,
      start: c.start,
      events: (c.events ?? []).map((e, i) => ({
        id: `mail${i + 1}`,
        type: "external",
        at: e.at,
        action: { kind: "mail", from: addr(e.from), from_name: e.from_name ?? c.people.find((p) => p.id === e.from)?.name, to: e.to.map(addr), subject: e.subject, body: e.body },
      })),
      stop: { at: c.stop },
      limits: { max_llm_calls: 90, max_cost_usd: 0.6, max_steps_per_actor: 40 },
    },
    world,
    parts,
  );
  return {
    name,
    split: c.split,
    trials: c.trials ?? 1,
    world,
    scenario,
    parts,
    files: c.files ?? {},
    away: c.away ?? {},
    problems: c.problems ?? [],
    notProblems: c.not_problems ?? [],
  };
}

/** 席を外している人あてのメールは、戻る時刻まで届かない（戻ったときに起こす）。声は、部屋を分けることで届かなくする。 */
class OfficeEnvironment extends MemoryEnvironment {
  constructor(world, options, away) {
    super(world, options);
    this.away = Object.entries(away).map(([actor, until]) => ({ actor, address: addr(actor), until: parseClock(until) }));
    this.held = [];
  }

  async start(run) {
    this.runHandle = run;
  }

  hold(id) {
    const mail = this.inbox.find((m) => m.id === id);
    for (const a of this.away) {
      if (!mail?.to.includes(a.address) || this.runHandle.now() >= a.until) continue;
      mail.to = mail.to.filter((t) => t !== a.address);
      this.held.push({ ...a, mail });
    }
  }

  release() {
    this.held = this.held.filter((h) => {
      if (this.runHandle.now() < h.until) return true;
      h.mail.to = [...h.mail.to, h.address];
      return false;
    });
  }

  workstation(id) {
    const port = super.workstation(id);
    return {
      call: async (op, args) => {
        if (op.startsWith("mail.")) this.release();
        const r = await port.call(op, args);
        if (op === "mail.send" && r.ok) this.hold(r.result.id);
        return r;
      },
    };
  }

  async deliverMail(mail) {
    const r = await super.deliverMail(mail);
    this.hold(r.id);
    return r;
  }

  async atRest(run, _now, next) {
    for (const h of this.held) if ((!next || next.at > h.until) && run.wake(h.actor, h.until)) return "again";
    return null;
  }
}

/** 1 試行を流して、記録を store に書く。 */
export function runTrial(c, { llm, store, trial }) {
  const env = new OfficeEnvironment(c.world, { files: c.files }, c.away);
  return runWorld({ world: c.world, scenario: c.scenario, env, store, llm, runId: `${c.name}-${trial}`, trial, worldRecord: { world: c.world } });
}

/**
 * 仕込んだ問題が、この記録で実際に起きたか。起きていない問題は、拾えなくても逃しに数えない。
 * happened は Scenario と同じ伝達の条件（from / to は人の id）と、wrote: {by, path}（その人がそのファイルを書いた）。
 */
export function happened(condition, facts) {
  if (!condition) return true;
  const order = mailOrderFromFacts(facts);
  const messages = facts
    .filter((f) => f.type === "mail_sent")
    .map((f) => ({ id: f.id, via: "mail", from: f.from, to: [f.to ?? []].flat(), cc: [], subject: f.subject, body: "", t: order.get(f.mail_id) ?? 0 }))
    .concat(saysFromFacts(facts, addr));
  const at = (p) => p && { ...p, ...(p.from ? { from: addr(p.from) } : {}), ...(p.to ? { to: addr(p.to) } : {}), ...(p.after ? { after: at(p.after) } : {}) };
  const test = (c) => {
    if (c.all) return c.all.every(test);
    if (c.any) return c.any.some(test);
    if (c.wrote) return facts.some((f) => (f.type === "file_created" || f.type === "file_modified") && f.actor === c.wrote.by && f.path === c.wrote.path);
    return evalCondition({ message_exists: at(c.message) }, { messages, files: [] });
  };
  return test(condition);
}

/**
 * 1 回の判定の採点。clusters は { id, cause, kinds } の並び、matches は答え合わせの { cluster, problems }。
 * 模擬の都合（simulation_artifact）のまとまりは、利用者に見せる課題の数に入らないので除く。
 */
export function score(problems, clusters, matches) {
  const shown = clusters.filter((c) => c.cause !== "simulation_artifact");
  const ids = new Set(problems.map((p) => p.id));
  const hit = new Map(shown.map((c) => [c.id, [...new Set((matches.find((m) => m.cluster === c.id)?.problems ?? []).filter((p) => ids.has(p)))]]));
  const found = problems.filter((p) => [...hit.values()].some((v) => v.includes(p.id)));
  return {
    planted: problems.length,
    found: found.length,
    missed: problems.filter((p) => !found.includes(p)).map((p) => p.id),
    extra: shown.filter((c) => !hit.get(c.id).length).map((c) => c.id),
    over_merged: shown.filter((c) => hit.get(c.id).length > 1).length,
    over_split: found.reduce((n, p) => n + [...hit.values()].filter((v) => v.includes(p.id)).length - 1, 0),
    kind_ok: found.filter((p) => shown.some((c) => hit.get(c.id).includes(p.id) && c.cause === "work_process" && c.kinds.some((k) => [p.kind].flat().includes(k)))).length,
  };
}

export const caseDir = (base, name) => path.join(base, "records", name);
