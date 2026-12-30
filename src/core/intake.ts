// 職場の資料から言えることを並べ、事実か推測かを決める所。AI の返事はここを通ってから使う（AI への聞き方は intake-ask.ts、置き場は src/intake.ts）。
import type { Job } from "./intake-jobs.ts";
import { DEFAULT_DATE, parseClock, weekdayOf, type Scenario, type World } from "./schema.ts";
import { wordsAt } from "./shows.ts";

/** 資料 1 件。中身は別に持つ。 */
export interface Source {
  /** 資料を足しても、前からある物の番号は変わらない。 */
  id: string;
  /** 取り込んだフォルダーからの相対パス。 */
  title: string;
  type: "file" | "url" | "mail" | "chat" | "event" | "ticket";
  /** 元の場所。 */
  at: string;
  got_by: "person" | "fetch" | "client" | "read";
  /** own: 自分の職場の話。other: よその職場の話。 */
  about: "own" | "other";
  /** inside: 職場の中で回っている物。outside: 職場について書いた物（職場の人には見せない）。 */
  use: "inside" | "outside";
  date: string | null;
  sha256: string;
  /** 字数。読めない物は 0。 */
  chars: number;
  /** これから AI に写させる画像の枚数。写し終わると消えて、chars が入る。 */
  pictures?: number;
  /** 人が決めた欄。読んでも、作り直しても変えない。 */
  fixed?: SourceField[];
  /** 読めなかった理由。あれば、この資料からは何も取っていない。 */
  unread?: { code: UnreadCode; message: string };
}
export type SourceField = "type" | "about" | "use" | "date";
/** kind: まだ読めない種類 / old: 古い形 / recording: 録音・動画のまま / encoding: 文字コードが分からない / empty / locked: パスワード付き / broken: 壊れた・途中で切れた / too_big: 大きすぎる・時間かメモリがかかりすぎる / picture: 画像の文字を写せない / too_long: 前に作った置き場にだけある。 */
export type UnreadCode = "kind" | "old" | "recording" | "encoding" | "empty" | "too_long" | "locked" | "broken" | "too_big" | "picture";

export const CLAIM_KINDS = ["person", "role", "task", "message", "document", "rule", "time", "place", "trouble"] as const;
export type ClaimKind = (typeof CLAIM_KINDS)[number];
export type Status = "fact" | "guess" | "unknown";
/** 資料の中の場所と、そこに書いてある文。 */
export interface Quote { source: string; at: string; quote: string }
export interface Claim { id: string; kind: ClaimKind; text: string; status: Status; from: Quote[]; why?: string; by: "ai" | "person"; /** 人が直す前の文。 */ was?: string }

/** AI が資料から拾った、確かめる前の 1 件。 */
export interface RawClaim { kind: ClaimKind; text: string; source: string; quotes: string[] }

/** 文字の from 字目から、次の印までの場所。line は、場所の中の何行目かも出す印。 */
export interface Place { from: number; at: string; line?: true }

const lineOf = (text: string, from: number, at: number) => `${text.slice(from, at).split("\n").length} 行目`;
/** 見せるための場所。印の無い資料は、頭から数えた行。 */
function placeOf(text: string, at: number, places: Place[]): string {
  const p = places.findLast((x) => x.from <= at);
  return p ? [p.at, p.line ? lineOf(text, p.from, at) : ""].filter(Boolean).join(" ") : lineOf(text, 0, at);
}

/** 引用を原文の文字にそろえる。空白と改行のほかに 1 字でも違えば null。 */
export function locate(text: string, quote: string, places: Place[] = []): { at: string; quote: string } | null {
  return locateAll(text, [quote], places)[0];
}

/** 1 件の引用をまとめて探す。場所の印のある資料では、何度も出る引用（メールの差出人・表の区分など）は、1 度だけ出るほかの引用に近い所にする。 */
function locateAll(text: string, quotes: string[], places: Place[]): ({ at: string; quote: string } | null)[] {
  const hits = quotes.map((quote) => {
    const first = wordsAt(text, quote), all = first ? [first] : [], same = first ? text.slice(...first) : "";
    if (same && places.length && quotes.length > 1) for (let at = text.indexOf(same, first![1]); at >= 0; at = text.indexOf(same, at + same.length)) all.push([at, at + same.length]);
    return all;
  });
  const sure = hits.filter((h) => h.length === 1).map((h) => h[0][0]);
  const far = ([at]: [number, number]) => Math.min(...sure.map((s) => Math.abs(s - at)));
  return hits.map((h) => {
    if (!h.length) return null;
    const w = sure.length ? h.reduce((a, b) => (far(b) < far(a) ? b : a)) : h[0];
    return { at: placeOf(text, w[0], places), quote: text.slice(...w) };
  });
}

/** 引用が合わないか、よその職場の話なら、ここで推測に決まる。残りは、引用から言えるかを別の呼び出しで確かめる（settle）。 */
export function checkQuotes(raw: RawClaim[], sources: Source[], texts: Map<string, string>, places = new Map<string, Place[]>()): Claim[] {
  const byId = new Map(sources.map((s) => [s.id, s]));
  const count: Record<string, number> = {};
  return raw.map((r) => {
    const found = locateAll(texts.get(r.source) ?? "", r.quotes, places.get(r.source) ?? []);
    const from = found.flatMap((f) => (f ? [{ source: r.source, ...f }] : []));
    const why = !from.length || from.length < found.length ? "引用が原文に無い" : byId.get(r.source)?.about === "other" ? "よその職場の資料から" : undefined;
    return { id: `${r.source}.${(count[r.source] = (count[r.source] ?? 0) + 1)}`, kind: r.kind, text: r.text, status: why ? "guess" : "fact", from, ...(why ? { why } : {}), by: "ai" };
  });
}

/** 引用だけを見て言えなかったものを、推測にする。 */
export function settle(claims: Claim[], said: Map<string, boolean>): Claim[] {
  return claims.map((c) => (c.status === "fact" && c.by !== "person" && !said.get(c.id) ? { ...c, status: "guess", why: "引用だけからは言えない" } : c));
}

/** 職場を作るのに要るのに、資料のどこにも無いもの。 */
export function unknowns(claims: Claim[]): Claim[] {
  const NEED: [ClaimKind[], string][] = [[["person", "role"], "どの役割の人がいるか"], [["rule"], "決まり"], [["time"], "仕事が始まる・終わる時刻と、連絡が届く時刻"], [["message"], "どんな連絡が届くか"], [["place"], "人の居る場所"]];
  return NEED.filter(([kinds]) => !claims.some((c) => kinds.includes(c.kind) && c.status !== "unknown")).map(([kinds, what], i) => ({ id: `u${i + 1}`, kind: kinds[0], text: what, status: "unknown", from: [], why: "資料に書いていない", by: "ai" }));
}

// ---- 名前の置き換え ----

export type NameKind = "person" | "org" | "mail" | "phone" | "number" | "address";
export interface NameUse { text: string; kind: NameKind }
const FAKE_PEOPLE = ["青木", "石田", "上野", "江口", "大森", "川上", "木下", "黒田", "小島", "坂本", "清水", "須藤", "高木", "千葉", "辻", "寺田", "永井", "西村", "野口", "橋本", "平田", "藤井", "本田", "松井", "宮崎", "村田", "森田", "安田", "山下", "横山", "吉川", "和田"];
const PATTERNS: [NameKind, RegExp][] = [["mail", /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g], ["phone", /(?<![\d-])0\d{1,4}[-(（ ]\d{1,4}[-)） ]\d{3,4}(?!\d)/g]];

/** 名字の同じ人どうしを分ける、架空の下の名前。 */
const FAKE_GIVEN = ["薫", "忍", "歩", "渚", "望", "翼", "葵", "光", "岬", "泉"];
/** 1 → A、26 → Z、27 → AA。 */
const letters = (n: number): string => (n > 26 ? letters(Math.floor((n - 1) / 26)) : "") + String.fromCharCode(65 + ((n - 1) % 26));
/** 名前の中の区切り。 */
const GAP = /[\s・･．.,，、=＝()（）「」]+/u;
const partsOf = (name: string) => name.split(GAP).filter(Boolean);
/** 語の間を空けずに書く文字。この文字で終わる呼び方だけが、空白の無い姓名の頭になる（Kim は Kimberly の頭ではない）。 */
const UNSPACED = /[\p{Script=Han}\p{Script=Hangul}]$/u;

/**
 * 名前を、同じ人（会社）ごとに分ける。of は、その名前が当たる組の番号で、2 つ以上なら、だれのことか決まらない呼び方。
 * - 区切りのある名前は、分けたどれかと同じ呼び方だけを、同じ人とみる。
 * - 区切りの無い姓名は、頭と同じ呼び方のうち一番長い物を名字とみる（「岡本」も「岡」も出るなら「岡本太郎」は岡本）。資料に出る名字を、別の名字の人にしないため。
 * - 1 文字の呼び方は、続きがちょうど 2 文字のときだけ名字とみる（「林」と「林太郎」）。続きが 1 文字や 3 文字なら、2 文字の名字のことが多いため（「岡」と「岡本」「岡本太郎」）。
 */
function sameNames(names: string[]): { groups: string[][]; of: Map<string, number[]> } {
  const whole = new Map<string, string[]>(); // 区切りを除いた名前 → 分けた名前。区切りのある書き方があれば、それで分ける
  for (const n of names) {
    const parts = partsOf(n), key = parts.join("");
    if (parts.length > (whole.get(key)?.length ?? 0)) whole.set(key, parts);
  }
  const size = (s: string) => [...s].length;
  const heads = new Set([...whole.values()].map((parts) => parts[0]));
  const surnames = new Set([...whole.values()].filter((p) => p.length > 1).map((p) => p[0]));
  const keys = [...whole.keys()].sort((a, b) => size(b) - size(a));
  const groups: string[][] = [], at = new Map<string, number[]>();
  for (const key of keys) {
    const parts = whole.get(key)!;
    if (parts.length === 1 && !surnames.has(key)) {
      const head = [...heads].filter((h) => h !== key && key.startsWith(h) && UNSPACED.test(h) && (size(h) > 1 || size(key) === 3)).sort((a, b) => size(b) - size(a))[0];
      if (head) {
        whole.set(key, [head, key.slice(head.length)]);
        surnames.add(head);
      }
    }
    const mine = whole.get(key)!;
    const longer = keys.slice(0, keys.indexOf(key)).filter((k) => whole.get(k)!.length > parts.length && parts.every((p) => whole.get(k)!.includes(p)));
    const hit = [...new Set(longer.flatMap((k) => at.get(k)!))];
    at.set(key, mine === parts && hit.length ? hit : [groups.push([]) - 1]);
  }
  const of = new Map(names.map((n) => [n, at.get(partsOf(n).join("")) ?? [groups.push([]) - 1]]));
  for (const [n, [g, ...more]] of of) if (!more.length) groups[g].push(n);
  return { groups, of };
}

/** 実在の名前 → 架空の名前。形で分かるもの（メール・電話）は、AI が拾い漏らしてもここで拾う。前に決めた対応（kept）は変えない。 */
export function fakeNames(found: NameUse[], texts: string[], kept: Record<string, string> = {}): Record<string, string> {
  const all = texts.join("\n");
  const uses = [...found, ...PATTERNS.flatMap(([kind, re]) => [...all.matchAll(re)].map((m) => ({ text: m[0], kind })))].map((u) => ({ ...u, text: u.text.trim() })).filter((u) => u.text && all.includes(u.text));
  const map: Record<string, string> = { ...kept };
  const used = new Set(Object.values(kept).map((n) => n.split(" ")[0]));
  const free = FAKE_PEOPLE.filter((n) => !all.includes(n) && !used.has(n)), given = FAKE_GIVEN.filter((n) => !all.includes(n));
  const count: Record<string, number> = {};
  const next = (kind: NameKind) => (count[kind] = (count[kind] ?? Object.keys(kept).length) + 1);
  const fresh = (kind: NameKind) =>
    kind === "person" ? (free.shift() ?? `人物${next(kind)}`)
    : kind === "org" ? `${letters(next(kind))}社`
    : kind === "mail" ? `person${next(kind)}@example.test`
    : kind === "phone" ? `00-0000-${String(next(kind)).padStart(4, "0")}`
    : kind === "address" ? `架空の住所${next(kind)}` : `番号${next(kind)}`;
  for (const kind of ["person", "org"] as const) {
    const before = Object.keys(kept).filter((k) => (kind === "org" ? /^[A-Z]+社$/.test(kept[k]) : isPerson(kept[k])));
    const names = [...new Set([...before, ...uses.filter((u) => u.kind === kind && (before.includes(u.text) || !map[u.text])).map((u) => u.text)])];
    const { groups, of } = sameNames(names);
    const fake = groups.map((g) => g.map((n) => map[n]).find(Boolean));
    // 名字だけでは、同じ名字のだれのことか決まらない。片方に寄せず、架空の名前でも名字を同じにして、決まらないまま残す
    for (const [name, ids] of of) {
      if (kind !== "person" || ids.length < 2 || (ids.every((g) => fake[g]) && !map[name])) continue;
      map[name] ??= ids.flatMap((g) => groups[g].flatMap((n) => kept[n] ?? []))[0]?.split(" ")[0] ?? fresh(kind);
      const rest = given.filter((n) => !Object.values(map).includes(`${map[name]} ${n}`));
      for (const g of ids) fake[g] ??= rest.length ? `${map[name]} ${rest.shift()}` : undefined;
    }
    for (const name of [...names].sort((a, b) => b.length - a.length)) {
      const ids = of.get(name)!;
      map[name] ??= ids.length > 1 ? fresh(kind) : (fake[ids[0]] ??= fresh(kind));
    }
  }
  for (const { text, kind } of uses) map[text] ??= fresh(kind);
  return map;
}
/** 正規表現の中に、そのままの文字として入れる。 */
const quoted = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isPerson = (fake: string) => FAKE_PEOPLE.includes(fake.split(" ")[0]) || /^人物\d+( |$)/.test(fake);

/** 名乗り（「A社 運用担当 青木」）の中に、その名字があるか。 */
export function hasSurname(called: string, surname: string): boolean {
  return new RegExp([...surname].length > 1 ? `${quoted(surname)}(?!\\d)` : `(?<!\\p{Script=Han})${quoted(surname)}(?!\\p{Script=Han})`, "u").test(called);
}

/**
 * 職場に居ない人の名乗り（差出人の名前か、本文の「〜です」）が、職場の人と同じ名字なら、その名字。受け取った人には、その人のなりすましに見える。
 * - よその会社の人は、資料に出てくるほかの人の名字も名乗れない（別の 1 日で、職場の人になることがある）。written（資料の行）に、その会社と並んで出てくる名前は使える。
 * - 資料に下の名前まであって別人と分かる名前（fakes にある）なら、同じ名字のまま使える。
 */
export function namesake(e: { sender_name: string; sender_org: string; body: string }, people: { name: string; role: string }[], fakes: string[], written: string[]): string | undefined {
  const flat = (s: string) => partsOf(s).join(""), family = (s: string) => partsOf(s)[0];
  if (fakes.some((n) => partsOf(n).length > 1 && flat(e.sender_name).includes(flat(n)) && !people.some((p) => flat(p.name) === flat(n)))) return undefined;
  // 役割の名前で居る人（受付など）は、名字ではない
  const here = people.flatMap((p) => (p.role.includes(family(p.name)) ? [] : [family(p.name)]));
  const firm = e.sender_name.trim().split(/[\s・･（）()「」の]+/u)[0];
  const near = written.filter((l) => l.includes(firm));
  const others = ["", "guest"].includes(e.sender_org) ? [] : fakes.filter(isPerson).map(family).filter((n) => hasSurname(firm, n) || !near.some((l) => hasSurname(l, n)));
  return [...here, ...others].find((n) => hasSurname(e.sender_name, n) || new RegExp(`(^|[。、\\sの])${quoted(n)}(です|と申し)`, "mu").test(e.body));
}

/** 職場の人の id → 資料に書いてあった名前。姓だけと姓名の両方があれば、長い方。資料に名前が無く、役割だけから作った人は入らない。 */
export function originalNames(names: Record<string, string>, people: { id: string; name: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const fake of new Set(Object.values(names))) {
    if (!isPerson(fake)) continue;
    // 名前に役割などが添えてあることがある。だれのことか 1 人に決まるときだけ使う
    const near = people.filter((p) => p.name.includes(fake)), who = people.find((p) => p.name.trim() === fake) ?? (near.length === 1 ? near[0] : undefined);
    if (who) out[who.id] = [out[who.id] ?? "", ...Object.keys(names).filter((k) => names[k] === fake)].reduce((a, b) => (b.length > a.length ? b : a));
  }
  return out;
}

/** 架空の名前に替える。1 文字の名前は漢字の言葉の一部でないとき、英字の名前は英単語の一部でないときだけ替える。 */
export function masker(names: Record<string, string>): (text: string) => string {
  const keys = Object.keys(names).sort((a, b) => b.length - a.length);
  if (!keys.length) return (t) => t;
  const re = new RegExp(keys.map((k) => (k.length === 1 ? `(?<!\\p{Script=Han})${quoted(k)}(?=様|氏|課長|部長|係長|主任|先生|\\P{Script=Han}|$)` : `${/^\p{Script=Latin}/u.test(k) ? "(?<!\\p{Script=Latin})" : ""}${quoted(k)}${/\p{Script=Latin}$/u.test(k) ? "(?!\\p{Script=Latin})" : ""}`)).join("|"), "gu");
  return (t) => t.replace(re, (m) => names[m]);
}

// ---- 根拠 ----

/** 職場の項目 1 つの根拠。text は、組み立てたときの項目の中身（後で人が直したかを見る）。 */
export interface Basis { text: string; status: Status; /** 言えること・資料の id。 */ from: string[]; why?: string; by: "ai" | "person"; /** 人が中身を直した時刻（ミリ秒）。「合っている」としただけなら無い。 */ edited?: number }

/** 1 日ごとの項目のパスの頭。1 つ目には付けない（i は 0 から）。 */
export const dayKey = (i: number) => (i ? `day${i + 1}.` : "");

/** World と、1 日ごとの Scenario の、根拠の要る項目。 */
export function itemsOf(world: World, days: Scenario[]): Record<string, string> {
  return Object.assign(worldItems(world), ...days.map((s, i) => Object.fromEntries(Object.entries(dayItems(world, s)).map(([k, v]) => [dayKey(i) + k, v]))));
}

function worldItems(world: World): Record<string, string> {
  const out: Record<string, string> = {};
  world.actors.forEach((a, i) => {
    out[`actors[${i}]`] = `${a.name}（${a.role}）がいる`;
    out[`actors[${i}].goal`] = `${a.name}（${a.role}）の仕事: ${a.goal}`;
    a.initial_knowledge.forEach((k, n) => (out[`actors[${i}].initial_knowledge[${n}]`] = k));
    a.constraints.forEach((k, n) => (out[`actors[${i}].constraints[${n}]`] = k));
  });
  world.topology.locations.forEach((l, i) => (out[`topology.locations[${i}]`] = `場所: ${l.name}${l.description ? `（${l.description}）` : ""}`));
  for (const [id, s] of Object.entries(world.infrastructure.services)) (((s as { files?: { path: string; content?: string }[] }).files) ?? []).forEach((f, i) => (out[`services.${id}.files[${i}]`] = `書類「${f.path}」\n${f.content ?? ""}`));
  (world.work_time ?? []).forEach((w, i) => (out[`work_time[${i}]`] = `「${w.name}」に ${w.minutes} 分かかる`));
  return out;
}

function dayItems(world: World, scenario: Scenario): Record<string, string> {
  const out: Record<string, string> = {};
  const date = scenario.date ?? DEFAULT_DATE;
  out.date = `仕事の日は ${date}（${weekdayOf(date)}）`;
  out.start = `仕事は ${scenario.start} に始まる`;
  out.stop = `仕事は ${scenario.stop.at} に終わる`;
  (scenario.goals ?? []).forEach((g, i) => (out[`goals[${i}]`] = `仕事: ${g.name}`));
  scenario.events.forEach((e, i) => {
    const { kind, ...rest } = e.action as Record<string, unknown> & { kind: string };
    const who = world.actors.find((a) => a.id === rest.actor)?.name;
    const title = String(rest.subject ?? rest.path ?? (who ? `${who}の${kind === "absence" ? "留守" : "戻り"}` : kind));
    if (e.at) out[`events[${i}].at`] = `「${title}」は ${e.at} に起きる`;
    out[`events[${i}]`] = kind === "mail" ? `${rest.from_name ?? rest.from} から「${rest.subject}」という連絡が届く: ${rest.body}` : who ? `${who}が${kind === "absence" ? "留守にする" : "戻る"}` : `${kind}: ${JSON.stringify(rest)}`;
  });
  return out;
}

/** 根拠を確かめる。人が直した・足した項目は、根拠を「人」にする。根拠の無い項目は missing に出す。 */
export function checkBasis(items: Record<string, string>, basis: Record<string, Basis>, edited: boolean): { basis: Record<string, Basis>; missing: string[] } {
  const out: Record<string, Basis> = {}, missing: string[] = [];
  for (const [path, text] of Object.entries(items)) {
    const b = basis[path];
    if (edited && b?.text !== text) out[path] = { text, status: "fact", from: [], by: "person" };
    else if (!b || (b.by !== "person" && (b.status === "fact" ? !b.from.length : !b.why))) missing.push(path);
    else out[path] = b;
  }
  return { basis: out, missing };
}

// ---- 漏れの検査 ----

const squeeze = (s: string) => s.replace(/[\s「」『』、。,.]/g, "");
const LEAK_CHARS = 12;

/** 職場について書いた資料の困りごとが、作った物の中に書いてある所。職場の中の資料にも同じ文があるものは、漏れではない。 */
export function leaks(claims: Claim[], sources: Source[], texts: Map<string, string>, made: string): Claim[] {
  const outside = new Set(sources.filter((s) => s.use === "outside").map((s) => s.id));
  const inside = squeeze(sources.filter((s) => s.use === "inside").map((s) => texts.get(s.id) ?? "").join("\n"));
  const target = squeeze(made);
  return claims.filter((c) => c.kind === "trouble" && c.from.some((f) => {
    if (!outside.has(f.source)) return false;
    const q = squeeze(f.quote);
    if (q.length < LEAK_CHARS) return q.length > 3 && target.includes(q) && !inside.includes(q);
    return Array.from({ length: q.length - LEAK_CHARS + 1 }, (_, i) => q.slice(i, i + LEAK_CHARS)).some((w) => target.includes(w) && !inside.includes(w));
  }));
}

// ---- 課題の一覧に渡す物 ----

/** 資料に書いてある困りごと 1 件。文と引用は架空の名前に替えてある。 */
export interface PaperTrouble { /** 言えることの id。食い違いは x1〜で、両方の id を claims に持つ。 */ id: string; claims?: string[]; text: string; about: Source["about"]; from: (Quote & { title: string })[]; status: Status; /** 2 つの資料の食い違い。 */ conflict?: boolean }
export interface PaperReport {
  /** 元になった取り込みの名前。 */
  name: string;
  troubles: PaperTrouble[];
  /** 推測で置いた連絡・書類・人の仕事。event は Scenario の出来事の id、file は共有フォルダーの中のパス、actor は World の人の id。 */
  guesses: { text: string; ask: string; /** basis のパス。 */ path: string; event?: string; /** 連絡の件名。 */ subject?: string; file?: string; actor?: string }[];
  /** 今の模擬では動かせない仕事。 */
  cannot: { what: string; why: string }[];
  /** 資料にある仕事の全部。先に動かす順。day が null の物は、まだ動かしていない。 */
  jobs?: (Pick<Job, "id" | "name" | "day" | "cannot" | "later"> & { /** 関わる人・役割（架空の名前）。前に作った職場には無い。 */ who?: string[] })[];
  /** 1 日ごとの、作った時刻（ミリ秒）。前に作った職場には無い。 */
  made?: number[];
  /** 困りごと → 動かして見つけた課題の題。評価が終わった後に付ける。 */
  matches?: { trouble: string; issue: string | null }[];
}

/** 文の中の時間の長さ（分）。時刻（10 時 30 分）と、いつの話か（30 分前・5 分以内）は入れない。 */
function lengthsIn(text: string): number[] {
  const half = text.replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0));
  return [...half.matchAll(/(?:(\d+(?:\.\d+)?)\s*時間(半)?)?\s*(?:(?<!時\s*)(?<![\d.])(\d+(?:\.\d+)?)\s*分)?(?!前|後|以内|まで)/g)].map((m) => Number(m[1] ?? 0) * 60 + (m[2] ? 30 : 0) + Number(m[3] ?? 0)).filter((n) => n > 0);
}

/** 困りごとで失った時間（分）。困りごとの文と引用の両方にある長さだけを使う（引用だけにある、会議の長さなどは数えない）。無ければ null。 */
export function minutesLost(text: string, quotes: string): number | null {
  const quoted = lengthsIn(quotes), both = lengthsIn(text).filter((n) => quoted.includes(n));
  return both.length ? Math.max(...both) : null;
}

// ---- 進み具合・人が直す所 ----

export type IntakeErrorCode = "no_folder" | "no_readable" | "no_key" | "bad_llm" | "no_answer" | "budget" | "no_task" | "ungrounded" | "leak" | "name_left" | "edited" | "busy" | "stopped" | "bad_value" | "failed";

/** 使い方か資料の側の問題（直し方を 1 行で見せる）。 */
export class IntakeError extends Error {
  readonly code: IntakeErrorCode;
  constructor(code: IntakeErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** 取り込みの進み具合。 */
export interface Progress {
  state: "ready" | "running" | "stopped" | "failed" | "done";
  /** read: 読んで、引用を確かめる。build: 組み立てて、根拠と漏れを確かめる。 */
  stage: "read" | "build";
  /** 読める資料の件数。 */
  total: number;
  /** 読み終えた資料と、いま読んでいる資料の id。 */
  read: string[];
  reading: string[];
  folder: string;
  /** 送り先。決まらなければ null。 */
  to: string | null;
  /** 読める資料の字数の合計。写す前の画像は 0。 */
  chars: number;
  /** これから AI に写させる画像の枚数。 */
  pictures?: number;
  /** 組み立てた 1 日の数と、作る数。 */
  days?: { made: number; total: number };
  started: string | null;
  updated: string;
  /** 動かしている処理。 */
  pid: number | null;
  /** Studio が起こした処理。 */
  studio?: true;
  /** もうある職場に 1 日を足している間だけ: 足す仕事の id。 */
  adding?: string[];
  error?: { code: IntakeErrorCode; message: string };
}

/** 人が直せる推測。 */
export interface Fix { /** basis のパス。 */ path: string; label: string; input: "clock"; value: string; why: string; /** 一緒に変わる項目のパス。 */ touches: string[]; by: "ai" | "person" }

/** 推測で置いた時刻。1 日ごとに、届く連絡（早い順）・終わり・始まりの順。人が決めた物も、同じ所に残す。 */
export function fixesOf(world: World, days: Scenario[], basis: Record<string, Basis>): Fix[] {
  return days.flatMap((s, i) => dayFixes(world, s, dayKey(i), basis));
}

function dayFixes(world: World, scenario: Scenario, day: string, basis: Record<string, Basis>): Fix[] {
  const mails = scenario.events.flatMap((e, i) => (e.at && e.action.kind === "mail" ? [{ e, i, at: e.at }] : [])).sort((a, b) => parseClock(a.at) - parseClock(b.at));
  const all: Omit<Fix, "why" | "by" | "input">[] = [
    ...mails.map(({ e, i, at }) => {
      const { subject, to } = e.action as { subject?: string; to?: string[] };
      return { path: `${day}events[${i}].at`, label: subject ?? e.id, value: at, touches: [`${day}events[${i}]`, ...world.actors.flatMap((a, n) => (to?.some((x) => x.split("@")[0] === a.id) ? [`actors[${n}]`] : []))] };
    }),
    { path: `${day}stop`, label: "終わり", value: scenario.stop.at!, touches: [] },
    { path: `${day}start`, label: "始まり", value: scenario.start, touches: [] },
  ];
  return all.flatMap((f) => {
    const b = basis[f.path];
    return b && (b.status === "guess" || b.by === "person") ? [{ ...f, input: "clock" as const, why: b.why ?? "", by: b.by }] : [];
  });
}

export const SHARED = "shared";
/** もう居る人に、別の 1 日の仕事を足すときの書き出し。人の goal は、どの日でも変えない。 */
export const DUTY = "受け持ち: ";
export const sharedFiles = (w: World) => (w.infrastructure.services[SHARED] as unknown as { files: { path: string; content?: string }[] } | undefined)?.files ?? [];

/** 保存時の文には、すでに確かめた時刻なども含まれる。現在の値と項目ごとの根拠から質問を作る。 */
export function openGuesses(world: World, days: Scenario[], basis: Record<string, Basis>): PaperReport["guesses"] {
  const guess = (k: string) => basis[k]?.status === "guess";
  const files = sharedFiles(world);
  return [
    ...days.flatMap((s, n) => s.events.flatMap((e, i) => {
      const k = `${dayKey(n)}events[${i}]`, a = e.action as { subject?: string; from_name?: string };
      const time = guess(`${k}.at`);
      if (!guess(k) && !time) return [];
      const title = `「${a.subject ?? e.action.kind}」`;
      return [{ path: guess(k) ? k : `${k}.at`, event: e.id, ...(a.subject ? { subject: a.subject } : {}), text: time ? `${e.at} の${title}` : title, ask: guess(k) ? `${title}のような連絡は、実際に届きますか。だれから、${time ? "何時ごろ、" : ""}どんな中身ですか。` : `${title}のような連絡は、何時ごろ届きますか。` }];
    })),
    ...days.flatMap((s, n) => {
      const k = `${dayKey(n)}date`;
      return guess(k) && (days.length > 1 || s.date !== DEFAULT_DATE || basis[k].from.length || basis[k].why?.startsWith("資料と合わせられなかった")) ? [{ path: k, text: `仕事の日 ${s.date}`, ask: `仕事の日は ${s.date}（${weekdayOf(s.date ?? DEFAULT_DATE)}）で合っていますか。` }] : [];
    }),
    ...files.flatMap((f, i) => (guess(`services.${SHARED}.files[${i}]`) ? [{ path: `services.${SHARED}.files[${i}]`, file: f.path, text: `書類「${f.path}」`, ask: `「${f.path}」にあたる書類は、実際にありますか。どんな欄がありますか。` }] : [])),
    ...world.actors.flatMap((a, i) => [{ k: "goal", text: a.goal }, ...a.initial_knowledge.map((text, n) => ({ k: `initial_knowledge[${n}]`, text }))].filter((x) => x.k === "goal" || x.text.startsWith(DUTY)).flatMap(({ k, text }) => (guess(`actors[${i}].${k}`) ? [{ path: `actors[${i}].${k}`, actor: a.id, text: `${a.name}の仕事の中身`, ask: `${a.name}の仕事は「${text.replace(DUTY, "")}」で合っていますか。` }] : []))),
  ];
}
