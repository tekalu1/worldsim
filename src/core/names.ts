// 人を指す言葉（id・メールアドレス・名前）から、画面と書き出しに出す名前を引く。id とアドレスは人には読めないので、そのまま出さない。

export interface Named {
  id: string;
  name: string;
  mail?: string;
  /** 職場の外の人。id はアドレス。 */
  outside?: true;
}

const key = (s: string) => s.normalize("NFKC").trim().toLowerCase();
/** id かアドレスの形。人が読む名前や役割ではない。 */
const CODE = /^[a-z0-9][\w.+-]*(@[\w.-]+)?$/i;
export const isCode = (s: string) => CODE.test(s.trim());

/** id・アドレス・名前のどれでも引く。アドレスの前半だけでも、それが 1 人に決まれば引く。 */
export function personOf(people: Named[], who: string): Named | undefined {
  const k = key(who);
  const exact = people.find((p) => [p.id, p.mail, p.name].some((x) => x && key(x) === k));
  if (exact || k.includes("@")) return exact;
  const near = people.filter((p) => [p.id, p.mail].some((x) => x?.includes("@") && key(x).split("@")[0] === k));
  return new Set(near.map((p) => p.name)).size === 1 ? near[0] : undefined;
}

/**
 * 模擬で動く人のうち、職場の社員。お客さまや取引先も人として動くことがあり、所属の違う人はアドレスの @ より後ろが違う。
 * 職場は、ほかの所属の親になっている所（example.test と guest.example.test なら example.test）か、人の一番多い所。決められなければ、全員を社員とみなす。
 */
export function staffOf(people: { id: string; mail?: string }[]): Set<string> {
  const home = (p: { mail?: string }) => p.mail?.split("@")[1]?.toLowerCase();
  const sizes = [...new Set(people.map(home))].filter((at) => at !== undefined)
    .map((at) => ({ at, n: people.filter((p) => home(p) === at || home(p)?.endsWith(`.${at}`)).length })).sort((a, b) => b.n - a.n);
  const own = sizes.length > 1 && sizes[0].n > sizes[1].n ? sizes[0].at : undefined;
  return new Set(people.filter((p) => !own || !home(p) || home(p) === own).map((p) => p.id));
}

/** 名前の引けないアドレスは、文の中ではこう書く。 */
const nameIn = (people: Named[], x: string) => personOf(people, x)?.name ?? (x.includes("@") ? "アドレス" : x);
/** 文の中の id かアドレスの形をした語。ファイル名とパスの一部・英語の文の中の語は、id と同じ綴りでも拾わない。 */
const WORD = /(?<![\w@./\\<+-]|[a-z] )[a-z][\w+-]*(?:\.[\w+-]+)*(?:@[\w-]+(?:\.[\w-]+)*)?(?![\w@/\\+-]|\.\w| [a-z])/gi;
/** 文の中の id とアドレスを名前に替える。かぎかっこで引いた id は、打ち込んだログイン名のように、記録にある字そのものなので残す。 */
export const withNames = (people: Named[], text: string) => text.replace(WORD, (x, at: number) => (!x.includes("@") && text[at - 1] === "「" && text[at + x.length] === "」" ? x : nameIn(people, x)));
/** 文の中の id だけを名前に替える。アドレスは、文が言っている中身のことがあるので残す。名前の後に添えた id は、同じ人を 2 度言うだけなので消す。 */
export function withoutIds(people: Named[], text: string): string {
  const named = text.replace(WORD, (x) => (x.includes("@") ? x : nameIn(people, x)));
  return named === text ? text : people.reduce((s, { name }) => s.replaceAll(`${name}（${name}）`, name).replaceAll(`${name}(${name})`, name), named);
}
/** 予定の連絡に出てくる、模擬で動かさない人を足す。id はアドレス。 */
export function withOutsiders(people: Named[], scenario: unknown): Named[] {
  const all = [...people];
  const collect = (v: unknown): void => {
    if (!v || typeof v !== "object") return;
    const { from, from_name } = v as Record<string, unknown>;
    if (typeof from === "string" && typeof from_name === "string" && !personOf(all, from)) all.push({ id: from, name: from_name, outside: true });
    Object.values(v).forEach(collect);
  };
  collect(scenario);
  return all;
}
/** 記録から引いた文は、アドレスだけを名前に替える。id と同じ綴りの語は、書いた人の言葉かもしれない。 */
export const withoutMail = (people: Named[], text: string) => text.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, (x) => nameIn(people, x));
