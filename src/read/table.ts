// 表を文字にする。Word・Excel・HTML のメールが、同じ形を通る。

/** 結合したセルの範囲。[行, 列, 終わりの行, 終わりの列]（0 から、終わりも含む）。 */
export type Merge = [number, number, number, number];

/** 長い表は、これだけ進むごとに題の行を書き直す（字）。分けて読んでも、どの列かが分かるように。 */
const HEAD_EVERY = 1500;

/** 縦に結合した値を行ごとに繰り返す長さ（字）。部署や区分のような短い名前だけ。長い説明を繰り返すと、同じ文が何度も出てくる。 */
const LABEL = 40;

/** 升の中の改行は空白にする。1 行が表の 1 行。 */
export const flat = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * 結合したセルの値を、見た人が受け取るとおりに升へ入れる。値は左上にだけある。
 * 縦の結合は、ほかの値がある行のそれぞれに入れる（部署の欄など）。横の結合は、すぐ下が 2 列以上に分かれているとき（まとめの題）だけ、かかる列に入れる。
 */
export function fillMerged(grid: (string | undefined)[][], merges: Merge[]): void {
  const own = new Map<number, Set<number>>();
  const at = (r: number) => own.get(r) ?? own.set(r, new Set((grid[r] ?? []).flatMap((x, c) => (x ? [c] : [])))).get(r)!;
  const fills: [number, number, string][] = [];
  for (const [r0, c0, r1, c1] of merges) {
    const v = grid[r0]?.[c0];
    if (!v) continue;
    const others = (r: number) => [...at(r)].some((c) => c < c0 || c > c1), group = c1 > c0 && others(r0) && [...at(r1 + 1)].filter((c) => c >= c0 && c <= c1).length > 1;
    const wide = group ? [...at(r1 + 1)].filter((c) => c > c0 && c <= c1) : [];
    for (let r = r0; r <= Math.min(r1, grid.length - 1); r++) if (r === r0 || (v.length <= LABEL && others(r))) for (const c of [c0, ...wide]) fills.push([r, c, v]);
  }
  for (const [r, c, v] of fills) (grid[r] ??= [])[c] = v;
}

export interface Row<T> { cells: { text: string; of: T }[] }

/** 升目を、行の並びにする。どの行にも値の無い列は外す。of は、その升の元の場所。 */
export function rowsOf<T>(grid: (string | undefined)[][], of: (row: number, column: number) => T): Row<T>[] {
  const used = new Set<number>();
  for (const r of grid) r?.forEach((x, c) => x && used.add(c));
  const columns = [...used].sort((a, b) => a - b);
  return Array.from(grid, (r, i) => {
    const last = r ? columns.findLastIndex((c) => r[c]) : -1;
    return { cells: columns.slice(0, last + 1).map((c) => ({ text: r[c] ?? "", of: of(i, c) })) };
  });
}

/** 空の行で区切られたかたまりごとに並べる。長いかたまりには、題の行（初めの、2 つ以上の値がある行）を挟み直す。null は空の行。 */
export function withHeads<T>(rows: Row<T>[]): (Row<T> | null)[] {
  const out: (Row<T> | null)[] = [];
  let head: Row<T> | undefined, size = 0;
  for (const r of rows) {
    if (!r.cells.length) {
      if (out.at(-1)) out.push(null);
      head = undefined;
      continue;
    }
    if (!out.at(-1)) size = 0;
    if (head && size > HEAD_EVERY) {
      out.push(null, head);
      size = 0;
    }
    out.push(r);
    if (r.cells.filter((c) => c.text).length > 1) head ??= r;
    size += r.cells.reduce((n, c) => n + c.text.length + 3, 0);
  }
  while (out.length && !out.at(-1)) out.pop();
  return out;
}

/** 表の 1 行。値が 1 つだけの行は、ただの文として出す。 */
export const lineOf = (cells: string[]) => (cells.length === 1 ? cells[0] : `| ${cells.join(" | ")} |`);
