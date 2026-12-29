// 2 つの職場で、渡された物の何が違うか。用件どうしの対応づけと、手間の理由に使う。
// 渡された物は、依頼の文・資料・人の設定・席を離れる仕事・対象のアプリ。AI が何をどれだけ書いたかは、渡された物の違いとはみなさない。
import type { Case, Visit, Work } from "./burden.ts";
import { addPace, noPace, paceMs, type Pace } from "./pace.ts";
import type { World } from "./schema.ts";

const MIN = 60_000;
type Actor = World["actors"][number];

export const median = (xs: number[]) => {
  const s = [...xs].sort((x, y) => x - y);
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : 0;
};
export const sumPace = (vs: Visit[]) => vs.map((v) => v.pace).reduce(addPace, noPace());
export const base = (path: string) => (path.includes("/") ? path.split("/").pop()! : path);
export const mins = (n: number) => `${Math.abs(n) >= 10 ? Math.round(n) : Math.round(n * 10) / 10} 分`;

// ---- 期限の話を除いた文 ----

const CLOCK = /(?:(?:今日|本日|明日|翌日|当日|午前|午後)の?\s*)*(?:\d{1,2}\s*(?:[:：]\s*\d{2}|時\s*(?:\d{1,2}\s*分|半)?)|正午)|\b\d{1,2}(?::\d{2})?\s*[ap]m\b/gi;
const DAY_WORD = /(?:(?:\d{1,2}\s*[月/]\s*)?\d{1,2}\s*日(?!間)|[月火水木金土日]曜日?|今日|本日|明日|明後日|翌日|当日|今週|来週|今月|来月|週末|月末|午前|午後|夕方|朝|昼|夜)中?/g;
const DUE_WORD = /締め?切り?|期限|必着|厳守|提出|至急|大?急ぎ?|早め|早く|余裕|時間|間に合\S?|以内|以降|構い|お?願い|\b(?:by|before|due|deadline|urgent|asap|no|rush|hurry|is|the|it|this|please|at|today|tomorrow|week)\b/gi;

/** 依頼の文から、いつまでにという話を除いたもの。締め切りだけが違う依頼は、仕事の量が同じとみなす。 */
const withoutDue = (text: string) => text.split(/(?<=[。\n！!]|\.\s)/).map((line) => {
  const rest = line.replace(CLOCK, "\u0000");
  const bare = rest.replace(DAY_WORD, "\u0000").replace(DUE_WORD, "");
  // 期限の話を除くと中身の語（漢字・カタカナ・英数字）が残らない文は、期限だけの文
  if (bare !== line && !/[\p{sc=Han}\p{sc=Katakana}A-Za-z0-9]/u.test(bare)) return "";
  return rest.replace(/\u0000\s*(?:まで(?:に|で)?は?|必着で?|締め?切り?で?)?、?/g, "");
}).join("").replace(/\s+/g, "");
const words = (s: string) => s.replace(/[\s\p{P}\p{S}\p{Cc}]/gu, "").toLowerCase();
/** 件名から期限の話を除いた、中身の語。「（15:00 まで）」「【至急】」だけが違う件名は、同じ件名とみなす。 */
const topic = (subject: string) => words(subject.replace(CLOCK, "").replace(DUE_WORD, "").replace(/まで|必着/g, ""));

// ---- 人の顔ぶれ ----

/** 全部の試行の人の顔ぶれをそろえる。片側にしかいない人は、もう片側では、その日の仕事も届いた連絡も無い人になる。 */
export function alignPeople(works: Work[]): Work[] {
  const everyone = [...new Set(works.flatMap((w) => w.days.map((d) => d.actor)))];
  return works.map((w) => {
    const missing = everyone.filter((id) => !w.days.some((d) => d.actor === id));
    const arrivals: Work["arrivals"] = new Map([...missing.map((id): [string, []] => [id, []]), ...w.arrivals]);
    return missing.length ? { ...w, days: [...w.days, ...missing.map((actor) => ({ actor, visits: [] }))], arrivals } : w;
  });
}

// ---- 用件の対応づけ ----

const grams = (s: string) => {
  const t = words(s);
  return new Set(t.length < 2 ? [t].filter(Boolean) : Array.from({ length: t.length - 1 }, (_, i) => t.slice(i, i + 2)));
};
/** 片側の、外から来た用件（届いた順）。 */
const requests = (side: Work[]) => {
  const all = new Map<string, Case>();
  for (const w of side) for (const [key, c] of w.cases) if (c.given && !all.has(key)) all.set(key, c);
  return [...all].map(([key, c]) => ({ key, c })).sort((x, y) => x.c.at - y.c.at);
};

/**
 * 2 つの職場の用件を 1 対 1 に対応づけ、b の用件に、対になる a の用件の鍵を付けて返す。
 * 送った人・受けた人・件名・本文（期限の話は除く）の近い組から順に決め、同じ近さなら届いた順の並びが近い方を取る。
 * どの依頼にも出てくる言い回しは、近さに数えない。
 */
export function pairCases(a: Work[], b: Work[]): Work[] {
  const [xs, ys] = [requests(a), requests(b)];
  const parts = (side: typeof xs) => side.map(({ c }) => ({ subject: grams(topic(c.subject)), body: grams(withoutDue(c.given)) }));
  const [px, py] = [parts(xs), parts(ys)];
  const often = (of: "subject" | "body") => {
    const count = (ps: typeof px) => {
      const n = new Map<string, number>();
      for (const p of ps) for (const g of p[of]) n.set(g, (n.get(g) ?? 0) + 1);
      return n;
    };
    const [na, nb] = [count(px), count(py)];
    return (g: string) => 1 / Math.max(na.get(g) ?? 0, nb.get(g) ?? 0);
  };
  const near = (x: Set<string>, y: Set<string>, weight: (g: string) => number) => {
    const sum = (gs: Iterable<string>) => [...gs].reduce((n, g) => n + weight(g), 0);
    const all = sum(x) + sum(y);
    return all ? (2 * sum([...x].filter((g) => y.has(g)))) / all : 1;
  };
  const [rareSubject, rareBody] = [often("subject"), often("body")];
  const pairs = xs.flatMap((x, i) => ys.map((y, j) => {
    const body = near(px[i].body, py[j].body, rareBody);
    const subject = x.c.subject && y.c.subject ? near(px[i].subject, py[j].subject, rareSubject) : body;
    return { i, j, score: 0.1 * Number(x.c.from === y.c.from) + 0.1 * Number(x.c.to === y.c.to) + 0.4 * subject + 0.4 * body };
  })).filter((p) => p.score > 0.5).sort((p, q) => q.score - p.score || Math.abs(p.i - p.j) - Math.abs(q.i - q.j) || p.i - q.i);
  const [usedA, usedB] = [new Set<number>(), new Map<number, number>()];
  for (const { i, j } of pairs) if (!usedA.has(i) && !usedB.has(j)) {
    usedA.add(i);
    usedB.set(j, i);
  }
  const taken = new Set(a.flatMap((w) => [...w.cases.keys()]));
  // 対の無い用件の鍵が、a の別の用件と同じになることがある（同じ人の同じ件名）
  const renamed = new Map(ys.map(({ key }, j) => [key, usedB.has(j) ? xs[usedB.get(j)!].key : taken.has(key) ? `${key}\n+` : key]));
  const to = (key: string) => renamed.get(key) ?? key;
  const keys = <T>(m: Map<string, T>) => new Map([...m].map(([k, v]) => [to(k), v]));
  return b.map((w) => ({
    ...w,
    days: w.days.map((d) => ({ ...d, visits: d.visits.map((v) => ({ ...v, case: to(v.case) })) })),
    arrivals: new Map([...w.arrivals].map(([actor, ms]) => [actor, ms.map((m) => ({ ...m, case: to(m.case) }))])),
    cases: keys(w.cases), materials: keys(w.materials), outputs: keys(w.outputs), texts: keys(w.texts), mails: keys(w.mails),
    screens: new Set([...w.screens].map(to)),
    waits: new Map([...w.waits].map(([pair, ms]) => {
      const [actor, ...key] = pair.split("\n");
      return [`${actor}\n${to(key.join("\n"))}`, ms];
    })),
  }));
}

// ---- 渡された物が違う用件 ----

const visitsOf = (w: Work, key: string) => w.days.flatMap((d) => d.visits.filter((v) => v.case === key));
const half = (side: Work[], test: (w: Work) => boolean) => side.filter(test).length * 2 >= side.length;
/** 用件の途中でたまたま開いただけの資料は、その用件の資料とみなさない。 */
const usualMaterials = (side: Work[], key: string) => {
  const paths = new Set(side.flatMap((w) => [...(w.materials.get(key)?.keys() ?? [])]));
  return new Set([...paths].filter((path) => half(side, (w) => !!w.materials.get(key)?.has(path))));
};
/** 決まりが両側で違う、席を離れる仕事の名前。 */
const changedAway = (a: Work, b: Work) => {
  const rules = (w: Work) => new Map((w.world.work_time ?? []).map((x) => [x.name, JSON.stringify(x)]));
  const [ra, rb] = [rules(a), rules(b)];
  return new Set([...ra.keys(), ...rb.keys()].filter((name) => ra.get(name) !== rb.get(name)));
};
const changedActors = (a: Work, b: Work) => {
  const [xa, xb] = [a, b].map((w) => new Map(w.world.actors.map((x) => [x.id, JSON.stringify(x)])));
  return new Set([...xa.keys(), ...xb.keys()].filter((id) => xa.get(id) !== xb.get(id)));
};

/** 渡された物が両側で違う用件。用件の鍵は、先に pairCases でそろえておく。 */
export function touchedCases(a: Work[], b: Work[]): Set<string> {
  const out = new Set<string>();
  const all = [...a, ...b];
  const keys = (side: Work[]) => new Set(side.flatMap((w) => [...w.cases.keys()]));
  const [ka, kb] = [keys(a), keys(b)];
  const away = changedAway(a[0], b[0]);
  for (const k of new Set([...ka, ...kb])) {
    const given = (side: Work[]) => new Set(side.flatMap((w) => {
      const c = w.cases.get(k);
      return c?.given ? `${topic(c.subject)}\n${withoutDue(c.given)}` : [];
    }));
    const [ga, gb] = [given(a), given(b)];
    if (!ka.has(k) || !kb.has(k) || [...ga].some((x) => gb.size && !gb.has(x))) out.add(k);
    const usual = new Set([...usualMaterials(a, k), ...usualMaterials(b, k)]);
    const seen = (side: Work[]) => {
      const by = new Map<string, Set<string>>();
      for (const w of side) for (const [path, text] of w.materials.get(k) ?? []) if (usual.has(path)) by.set(path, (by.get(path) ?? new Set()).add(text));
      return by;
    };
    const [ma, mb] = [seen(a), seen(b)];
    for (const [path, texts] of ma) if ([...texts].some((x) => [...(mb.get(path) ?? [])].some((y) => x !== y))) out.add(k);
    if (all.some((w) => w.screens.has(k)) && new Set(all.map((w) => w.other)).size > 1) out.add(k);
    if (all.some((w) => visitsOf(w, k).some((v) => v.work.some((x) => away.has(x.name))))) out.add(k);
  }
  // 人の設定が違えば、その人が当たる用件は同じとみなせない
  for (const id of changedActors(a[0], b[0])) for (const w of all) for (const v of w.days.find((d) => d.actor === id)!.visits) out.add(v.case);
  return out;
}

// ---- 手間の理由 ----

export interface AmountReason {
  /** 重い方が多い分（分）。渡された物の違いで説明できる分だけ。 */
  more: number;
  text: string;
}

/** 文に分ける。名前だけ・置き場所だけの行は、文に数えない。 */
const sentences = (text: string) => text.split(/(?<=[。！!])|\n/).map((x) => x.trim().replace(/^[」』）)]+/, "")).filter((x) => words(x.replace(/[~\w.-]*\/\S+/g, "")).length > 3);
const same = (x: string) => words(withoutDue(x));
/** 理由に添える短い引用。置き場所は名前だけにし、頭の番号と、途中で切れたかっこは落とす。 */
const quote = (s: string) => {
  let short = s.replace(/[~\w.-]*(?:\/[^\s/、。「」（）()]+)+\/([^\s/、。「」（）()]+)/g, "$1").replace(/^(?:[・■□●○※*-]|[(（]?\d+[.)）])\s*/, "").replace(/[。\s]+$/, "").replace(/\s+/g, " ");
  if (short.split("「").length !== short.split("」").length) short = short.replace(/[「」]/g, " ").trim();
  short = short.replace(/「/g, "『").replace(/」/g, "』");
  return `「${short.length > QUOTE ? `${short.slice(0, QUOTE)}…` : short}」`;
};
const QUOTE = 70;
/** 片側の引用の長さの合計の目安。 */
const QUOTES = 160;
const list = (xs: string[], join = "・", max = 3) => (xs.length > max ? `${xs.slice(0, max).join(join)}ほか ${xs.length - max} つ` : xs.join(join));
/** 文書の名前。同じ名前が並ぶときは、置いてあるフォルダーも付ける。 */
const named = (paths: string[]) => list(paths.map((p) => `「${paths.filter((x) => base(x) === base(p)).length > 1 ? p.split("/").slice(-2).join("/") : base(p)}」`), "");
/** 証拠の多い順に、長さの目安に収まるだけ選び、元の順に並べる。 */
const pick = <T extends { text: string; score: number }>(lines: T[], max: number): T[] => {
  let room = QUOTES;
  const top = [...lines].sort((x, y) => y.score - x.score).slice(0, max).filter((x, i) => (room -= Math.min(QUOTE, x.text.length)) >= 0 || !i);
  return lines.filter((x) => top.includes(x));
};
/** 人の設定のうち、文で書かれたもの。 */
const settings = (x?: Actor) => (x ? [x.goal, ...x.constraints, ...x.initial_knowledge].join("\n") : "");

/** 片側だけにある文。score は、その用件の仕事につながったと言える証拠の多さ。 */
interface Line {
  from: string;
  text: string;
  score: number;
}

/**
 * 重い方の手間を増やした、渡された物の違い。
 * 何かを頼む文（依頼・資料に足された決まり・人の設定）が違う用件は、そのために増えた書く・写す・読む・席を離れる分を理由にする。
 * 資料が長いだけの用件は、読む分と写す分だけを理由にし、書く長さの差は理由に入れない。
 */
export function amountReasons(heavy: Work[], light: Work[], touched: Set<string>, H: string, L: string): AmountReason[] {
  const out: AmountReason[] = [];
  const long: { key: string; docs: Doc[] }[] = [];
  const rest: AmountReason[] = [];
  const poolOf = (side: Work[]) => new Set([
    ...side.flatMap((w) => [...w.cases.values()].map((c) => c.given)),
    ...side.flatMap((w) => [...w.materials.values()].flatMap((m) => [...m.values()])),
    ...side[0].world.actors.map(settings),
  ].flatMap(sentences).map(same));
  const [hasH, hasL] = [poolOf(heavy), poolOf(light)];
  /** その文か、その文を丸ごと含む文が、もう片方にもある。 */
  const given = (x: string, had: Set<string>) => had.has(same(x)) || [...had].some((y) => y.includes(same(x)));
  for (const key of touched) {
    const mid = (side: Work[], of: (vs: Visit[]) => number) => median(side.map((w) => of(visitsOf(w, key))));
    const diff = (of: (vs: Visit[]) => number) => mid(heavy, of) - mid(light, of);
    const pace = (k: keyof Pace) => (vs: Visit[]) => sumPace(vs)[k];
    const away = (vs: Visit[]) => vs.flatMap((v) => v.work).reduce((n, x) => n + x.min, 0);
    const more = diff((vs) => paceMs(sumPace(vs)) / MIN + away(vs));
    if (more <= 0) continue;
    const [ch, cl] = [heavy, light].map((side) => side.flatMap((w) => w.cases.get(key) ?? [])[0]);
    const title = (ch ?? cl).title;

    const parts = [
      [diff(pace("typed_chars")) - diff(pace("copied_chars")), "自分で書く字"],
      [diff(pace("copied_chars")), "見て写す字"],
      [diff(pace("read_chars")), "読む字"],
    ].filter(([n]) => (n as number) >= 20).map(([n, name]) => `${name}が ${Math.round(n as number)} 字`);
    const amounts = parts.length ? `（${parts.join("、")}多い）` : "";
    const awayMore = diff(away);
    const usualAway = (side: Work[]) => new Set(side.flatMap((w) => visitsOf(w, key).flatMap((v) => v.work.map((x) => x.name))).filter((name) => half(side, (w) => visitsOf(w, key).some((v) => v.work.some((x) => x.name === name)))));
    const [awayH, awayL] = [usualAway(heavy), usualAway(light)];
    const goneOnly = [...awayH].filter((x) => !awayL.has(x));
    const goneText = awayMore >= 1 ? `席を離れる仕事が ${Math.round(awayMore)} 分多い${awayH.size ? `（${list(goneOnly.length ? goneOnly : [...awayH])}）` : ""}` : "";

    const made = (side: Work[]) => {
      const texts = side.map((w) => w.texts.get(key) ?? "").join("\n");
      // 頼まれていないのに AI が作った控えは、渡された物の違いではない
      return new Set([...new Set(side.flatMap((w) => [...(w.outputs.get(key)?.keys() ?? [])]))].filter((p) => p.includes("/") && half(side, (w) => !!w.outputs.get(key)?.has(p)) && (texts.includes(p) || texts.includes(stem(p)))));
    };
    const [madeH, madeL] = [made(heavy), made(light)];
    // もう片方でも頼まれていた物は、作ったかどうかが違っても、渡された物の違いではない
    const only = (mine: Set<string>, yours: Set<string>, other: Work[]) => [...mine].filter((p) => !yours.has(p) && !other.some((w) => w.texts.get(key)?.includes(p)));
    const [onlyH, onlyL] = [only(madeH, madeL, light), only(madeL, madeH, heavy)];
    /** ほかの用件でもう作った物を、この用件で作り直している。 */
    const redo = [...madeH].filter((p) => !madeL.has(p) && half(heavy, (w) => [...w.outputs].some(([k, made]) => k !== key && made.has(p))));

    if (!cl) {
      if (!ch.given) continue; // 社員が自分で始めた仕事は、渡された物の違いではない
      out.push({ more, text: [`「${title}」の仕事が ${H} だけにあり、${mins(more)}かかる${amounts}`, `依頼の文は${pick(sentences(ch.given).filter((x) => !given(x, hasL)).map((text) => ({ text, score: 0 })), 3).map((x) => quote(x.text)).join("")}`, redo.length ? `前に作った${named(redo)}を作り直す` : "", goneText].filter(Boolean).join("。") });
      continue;
    }

    const score = (text: string, only: string[], side: Work[]) => {
      const mine = grams(text);
      const said = grams(side.flatMap((w) => w.mails.get(key) ?? []).map((m) => m.text).join("\n"));
      return (only.some((p) => text.includes(p) || text.includes(stem(p))) ? 2 : 0) + ([...mine].filter((g) => said.has(g)).length >= mine.size * 0.8 ? 1 : 0);
    };
    const docs = documents(key, heavy, light);
    const changes = (side: Work[], other: Work[], c: Case, had: Set<string>, only: string[]): Line[] => {
      const lines = (from: string, text: string, weigh: (n: number) => number | undefined) => sentences(text).filter((x) => !given(x, had)).flatMap((x) => {
        const n = weigh(score(x, only, side));
        return n === undefined ? [] : [{ from, text: x, score: n }];
      });
      const people = changedActors(side[0], other[0]);
      return [
        ...lines("依頼の文", c.given, () => 2),
        // 元の文を残して書き足した資料は、頼みごとが変わったとみなす。丸ごと書き直した資料は、作る物を名指ししている文だけ
        ...docs.flatMap((d) => lines(`「${base(d.path)}」`, (side === heavy ? d.heavy : d.light) ?? "", (n) => (d.kept || n >= 2 ? n : undefined))),
        // 人の設定は、その人が知らせたか、作る物を名指ししている文だけ。連絡先の一覧のような、仕事につながらなかった文は出さない
        ...side[0].world.actors.filter((x) => people.has(x.id)).flatMap((x) => lines(`${x.name}の決まり`, settings(x), (n) => n || undefined)),
      ];
    };
    const [lh, ll] = [changes(heavy, light, ch, hasL, [...onlyH, ...redo]), changes(light, heavy, cl, hasH, onlyL)];
    const apps = [...heavy, ...light].some((w) => w.screens.has(key)) && heavy[0].other !== light[0].other;
    const rules = [...changedAway(heavy[0], light[0])].some((name) => awayH.has(name) || awayL.has(name));
    const skill = (w: Work, id: string) => {
      const x = w.world.actors.find((y) => y.id === id);
      return x && JSON.stringify([x.tool_proficiency, x.pace]);
    };
    const skilled = heavy[0].world.actors.filter((x) => skill(light[0], x.id) && skill(light[0], x.id) !== skill(heavy[0], x.id) && heavy.some((w) => w.days.some((d) => d.actor === x.id && d.visits.some((v) => v.case === key)))).map((x) => x.name);
    if (!lh.length && !ll.length && !apps && !rules && !skilled.length) {
      if (docs.length) long.push({ key, docs });
      else rest.push({ more, text: `「${title}」の仕事が ${mins(more)}多い${amounts}。渡された物のどこが効いたかは、記録からは分からない` });
      continue;
    }

    const told = (name: string, ls: Line[]) => {
      const top = pick(ls, 2);
      return top.length ? `${name} は${[...new Set(top.map((x) => x.from))].map((from) => `${from}に${top.filter((x) => x.from === from).map((x) => quote(x.text)).join("")}`).join("、")}とある` : "";
    };
    const times = (side: Work[], p: string) => median(side.map((w) => w.outputs.get(key)?.get(p)?.times ?? 0));
    const people = (side: Work[]) => {
      const all = new Set(side.flatMap((w) => (w.mails.get(key) ?? []).flatMap((m) => [m.from, ...m.to])));
      return [...all].filter((id) => half(side, (w) => (w.mails.get(key) ?? []).some((m) => m.from === id || m.to.includes(id))));
    };
    const mails = (side: Work[]) => median(side.map((w) => w.mails.get(key)?.length ?? 0));
    const asked = mails(heavy) - mails(light);
    const others = people(heavy).filter((id) => !people(light).includes(id) && !ch.to.split(",").includes(id)).map((id) => heavy[0].world.actors.find((x) => x.id === id)?.name ?? id);
    // やり取りが増えた用件で同じ物を書き直していれば、出し直しになっている
    const again = [...redo, ...(asked >= 1 ? [...madeH].filter((p) => madeL.has(p) && times(heavy, p) > times(light, p)) : [])];
    const fresh = onlyH.filter((p) => !redo.includes(p));
    const [readH, readL] = [docs.filter((d) => d.light === undefined), docs.filter((d) => d.heavy === undefined)];
    const longer = docs.filter((d) => !d.kept && d.light !== undefined && (d.heavy?.length ?? 0) > d.light.length);
    const size = (ds: Doc[]) => ds.reduce((n, d) => n + (d.heavy ?? d.light)!.length, 0);
    out.push({
      more,
      text: [
        `「${title}」の仕事が ${mins(more)}多い${amounts}`,
        [told(H, lh), told(L, ll)].filter(Boolean).join("、"),
        apps ? "対象のアプリか、その設定が違う" : "",
        skilled.length ? `${list(skilled)}の、道具の慣れか速さの設定が違う` : "",
        [
          fresh.length ? `${named(fresh)}を作る${onlyL.length ? `（${L} は${named(onlyL)}）` : ""}` : "",
          again.length ? `${named(again)}を書き直して出し直す` : "",
          readH.length ? `${readL.length ? `${L} にある${named(readL.map((d) => d.path))}（${size(readL)} 字）の代わりに` : ""}${named(readH.map((d) => d.path))}（${size(readH)} 字）を読む` : "",
          ...longer.map((d) => `「${base(d.path)}」が ${d.light!.length} 字から ${d.heavy!.length} 字に長い`).slice(0, 2),
          asked >= 1 ? `連絡が ${Math.round(asked)} 通多い${others.length ? `（${list(others)}ともやり取りする）` : ""}` : "",
        ].filter(Boolean).map((x, i) => (i ? x : `${H} では${x}`)).join("、"),
        goneText,
      ].filter(Boolean).join("。"),
    });
  }

  // 資料の違いだけの用件は、合わせて 1 つの理由にする
  const docs = [...new Map(long.flatMap((x) => x.docs).map((d) => [d.path, d])).values()].map((d) => ({ ...d, h: d.heavy?.length ?? 0, l: d.light?.length ?? 0 })).sort((x, y) => y.h - y.l - (x.h - x.l));
  const [h, l] = [docs.reduce((n, d) => n + d.h, 0), docs.reduce((n, d) => n + d.l, 0)];
  if (h > l) {
    const visits = heavy.flatMap((w) => long.flatMap((x) => visitsOf(w, x.key)));
    const all = sumPace(visits);
    const copied = long.reduce((n, { key }) => n + median(heavy.map((w) => sumPace(visitsOf(w, key)).copied_chars)) - median(light.map((w) => sumPace(visitsOf(w, key)).copied_chars)), 0);
    const more = ((h - l) * (all.read_chars ? all.read / all.read_chars : 0) + Math.max(0, copied) * (all.typed_chars ? all.type / all.typed_chars : 0)) / MIN;
    const top = docs[0];
    const heads = [top.heavy, top.light].map((x) => sentences(x ?? "")[0]);
    out.push({
      more,
      text: [
        `読む資料が長い。${H} は ${h} 字、${L} は ${l} 字で、読む${copied >= 20 ? "・写す" : ""}時間が ${mins(more)}多い`,
        docs.filter((d) => d.h > d.l).slice(0, 3).map((d) => `「${base(d.path)}」が ${d.l ? `${d.l} 字から ${d.h} 字` : `${H} だけにあり ${d.h} 字`}`).join("、"),
        heads[0] && heads[1] ? `「${base(top.path)}」の中身は、${H} が${quote(heads[0])}、${L} が${quote(heads[1])}` : "",
      ].filter(Boolean).join("。"),
    });
  }
  return out.length ? out : rest;
}

const stem = (path: string) => base(path).replace(/\.[^.]+$/, "");

interface Doc {
  path: string;
  heavy?: string;
  light?: string;
  /** 短い方の文の半分以上が、もう片方にも残っている。 */
  kept: boolean;
}

/** その用件で使った資料のうち、中身が違うものと、片方だけに渡されたもの。 */
function documents(key: string, heavy: Work[], light: Work[]): Doc[] {
  const [uh, ul] = [usualMaterials(heavy, key), usualMaterials(light, key)];
  const text = (side: Work[], path: string) => side.flatMap((w) => w.materials.get(key)?.get(path) ?? [])[0];
  /** もう片方にも置いてあった資料を開いたかどうかは、AI の選び方の違い。 */
  const placed = (side: Work[], path: string) => side[0].other.includes(path) || side.some((w) => [...w.materials.values()].some((m) => m.has(path)));
  return [...new Set([...uh, ...ul])].flatMap((path) => {
    const [h, l] = [text(heavy, path), text(light, path)];
    if (h === l) return [];
    if (h === undefined || l === undefined) return placed(h === undefined ? heavy : light, path) ? [] : [{ path, heavy: h, light: l, kept: false }];
    const [sh, sl] = [h, l].map((x) => new Set(sentences(x).map(same)));
    return [{ path, heavy: h, light: l, kept: [...sl].filter((x) => sh.has(x)).length * 2 >= Math.min(sh.size, sl.size) }];
  });
}
