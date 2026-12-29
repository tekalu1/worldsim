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

/** 名前の引けないアドレスは、文の中ではこう書く。 */
const nameIn = (people: Named[], x: string) => personOf(people, x)?.name ?? (x.includes("@") ? "アドレス" : x);
/** 文の中の id とアドレスを名前に替える。英語の文の中の語は、id と同じ綴りでも替えない。 */
export const withNames = (people: Named[], text: string) =>
  text.replace(/(?<![\w@./<-]|[a-z] )[a-z][\w.+-]*(?:@[\w-]+(?:\.[\w-]+)*)?(?![\w@/-]| [a-z])/gi, (x) => nameIn(people, x));
/** 記録から引いた文は、アドレスだけを名前に替える。id と同じ綴りの語は、書いた人の言葉かもしれない。 */
export const withoutMail = (people: Named[], text: string) => text.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, (x) => nameIn(people, x));
