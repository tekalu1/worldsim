// 比較の数え方と判定の線。AI もファイルも使わない。
// - 起きた割合（課題・目標・完了）は、Fisher の正確な検定。
// - 試行ごとの数（時間・やり直しなど）は、順位の和の並べ替え検定（正確）。
// - 一度にたくさん比べると偶然の差が混ざるので、まとめて補正する（Gilbert 2005 の、離散の検定向けの Benjamini-Hochberg）。
//   どれだけ偏っても有意になれない行（1 回だけ起きた課題など）は、数に入れない。

/** 判定。resolved=直った / reduced=減った / unclear=差があるとは言えない / increased=増えた / new=新しく起きた。 */
export type Verdict = "resolved" | "reduced" | "unclear" | "increased" | "new";

/** 偶然の差を「差がある」と言う割合の上限。割合の行（課題・目標・完了）と、数の行（時間・やり直しなど）に分けて持つ（合わせて 0.1）。 */
export const Q_RATES = 0.08;
export const Q_NUMBERS = 0.02;
/** 「あと何回流せば言えるか」は、この確からしさで言えるようになる回数。 */
export const POWER = 0.8;

const LOG_FACT: number[] = [0];
const logFact = (n: number): number => {
  for (let i = LOG_FACT.length; i <= n; i++) LOG_FACT[i] = LOG_FACT[i - 1] + Math.log(i);
  return LOG_FACT[n];
};
const logChoose = (n: number, k: number) => logFact(n) - logFact(k) - logFact(n - k);

/** 両側の Fisher の正確な検定。A の n1 回中 k1 回と、B の n2 回中 k2 回。 */
export function fisherP(k1: number, n1: number, k2: number, n2: number): number {
  const m = k1 + k2;
  const p = (x: number) => Math.exp(logChoose(n1, x) + logChoose(n2, m - x) - logChoose(n1 + n2, m));
  const limit = p(k1) * (1 + 1e-7);
  let sum = 0;
  for (let x = Math.max(0, m - n2); x <= Math.min(n1, m); x++) {
    const v = p(x);
    if (v <= limit) sum += v;
  }
  return Math.min(1, sum);
}

/** 合わせて m 回起きたとき、どう偏っても、これより小さい p にはならない。 */
export function minFisherP(n1: number, n2: number, m: number): number {
  const lo = Math.max(0, m - n2);
  const hi = Math.min(n1, m);
  return Math.min(fisherP(lo, n1, m - lo, n2), fisherP(hi, n1, m - hi, n2));
}

export interface TestResult {
  p: number;
  /** この行が取りうる最小の p。 */
  minP: number;
}

/**
 * まとめて比べた行のうち、差があると言える行。
 * k は「q/k 以下の p を取れる行が k 以下」になる最小の数（どう偏っても言えない行は数えない）。
 */
export function significant(tests: TestResult[], q: number): { flags: boolean[]; k: number; threshold: number } {
  let k = 1;
  while (tests.filter((t) => t.minP <= q / k * (1 + 1e-9)).length > k) k++;
  const testable = tests.map((t, i) => ({ ...t, i })).filter((t) => t.minP <= (q / k) * (1 + 1e-9));
  const sorted = testable.sort((a, b) => a.p - b.p);
  let cut = 0;
  sorted.forEach((t, r) => {
    if (t.p <= ((r + 1) * q) / k * (1 + 1e-9)) cut = r + 1;
  });
  const flags = tests.map(() => false);
  for (const t of sorted.slice(0, cut)) flags[t.i] = true;
  return { flags, k, threshold: q / k };
}

/** 同じ課題の二つの分母は同じ補正枠に入れる。指定課題だけは従来どおり別枠。 */
export function rateDecisions(tests: TestResult[], owners: number[], target: number) {
  const group = (selected: boolean) => significant(tests.map((t, i) =>
    (owners[i] === target) === selected ? t : { p: 1, minP: 1 }), Q_RATES);
  const rest = group(false);
  const focus = group(true);
  return {
    flags: owners.map((owner, i) => (owner === target ? focus : rest).flags[i]),
    k: rest.k,
    targetAlpha: focus.threshold,
  };
}

/** 割合の行の判定。 */
export function rateVerdict(k1: number, n1: number, k2: number, n2: number, isSignificant: boolean): Verdict {
  if (!isSignificant || n1 === 0 || n2 === 0) return "unclear";
  if (k2 / n2 < k1 / n1) return k2 === 0 ? "resolved" : "reduced";
  return k1 === 0 ? "new" : "increased";
}

/** 順位の和の並べ替え検定（両側）。組み合わせが多いときは、決まった乱数で抜き出す。 */
export function rankTest(xs: number[], ys: number[]): TestResult & { rankDelta: number } {
  const n1 = xs.length;
  const n = n1 + ys.length;
  if (!n1 || !ys.length) return { p: 1, minP: 1, rankDelta: 0 };
  const all = [...xs, ...ys];
  const order = all.map((_, i) => i).sort((a, b) => all[a] - all[b]);
  const ranks = new Array<number>(n);
  for (let i = 0; i < n; ) {
    let j = i;
    while (j < n && all[order[j]] === all[order[i]]) j++;
    for (let k = i; k < j; k++) ranks[order[k]] = (i + j + 1) / 2;
    i = j;
  }
  const mean = (n1 * (n + 1)) / 2;
  const sorted = [...ranks].sort((a, b) => a - b);
  const sumOf = (list: number[]) => list.reduce((a, b) => a + b, 0);
  // 正なら後の群の順位が高い。外れ値に引かれる平均値で検定の向きを決めない。
  const rankDelta = mean - sumOf(ranks.slice(0, n1));
  const observed = Math.abs(rankDelta);
  const extreme = Math.max(Math.abs(sumOf(sorted.slice(0, n1)) - mean), Math.abs(sumOf(sorted.slice(n - n1)) - mean));
  let total = 0;
  let asFar = 0;
  let farthest = 0;
  const count = (sum: number) => {
    total++;
    const d = Math.abs(sum - mean);
    if (d >= observed - 1e-9) asFar++;
    if (d >= extreme - 1e-9) farthest++;
  };
  if (Math.exp(logChoose(n, n1)) <= 200_000) {
    const walk = (from: number, left: number, sum: number) => {
      if (!left) return count(sum);
      for (let i = from; i <= n - left; i++) walk(i + 1, left - 1, sum + ranks[i]);
    };
    walk(0, n1, 0);
    return { rankDelta, p: extreme === 0 ? 1 : asFar / total, minP: extreme === 0 ? 1 : farthest / total };
  }
  let seed = 1;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const pool = [...ranks];
  for (let t = 0; t < 100_000; t++) {
    let sum = 0;
    for (let i = 0; i < n1; i++) {
      const j = i + Math.floor(random() * (n - i));
      [pool[i], pool[j]] = [pool[j], pool[i]];
      sum += pool[i];
    }
    count(sum);
  }
  return { rankDelta, p: extreme === 0 ? 1 : (asFar + 1) / (total + 1), minP: extreme === 0 ? 1 : 1 / (total + 1) };
}

const binomial = (n: number, p: number) =>
  Array.from({ length: n + 1 }, (_, k) => (p <= 0 ? Number(k === 0) : p >= 1 ? Number(k === n) : Math.exp(logChoose(n, k) + k * Math.log(p) + (n - k) * Math.log(1 - p))));

const REJECT = new Map<string, number[]>();

/**
 * 両側とも n 回のとき、合わせて m 回起きたうち、少ない側が何回以下なら p が alpha 以下か（m ごと。無ければ -1）。
 * 回数が同じなら分布は左右対称なので、p は片側の裾の 2 倍になる（fisherP と同じ値）。
 */
function rejectUpTo(n: number, alpha: number): number[] {
  const key = `${n}:${alpha}`;
  let out = REJECT.get(key);
  if (out) return out;
  out = [];
  for (let m = 0; m <= 2 * n; m++) {
    let last = -1;
    let tail = 0;
    for (let x = Math.max(0, m - n); 2 * x < m; x++) {
      tail += Math.exp(logChoose(n, x) + logChoose(n, m - x) - logChoose(2 * n, m));
      if (2 * tail > alpha * (1 + 1e-9)) break;
      last = x;
    }
    out.push(last);
  }
  REJECT.set(key, out);
  return out;
}

/** A で割合 p1、B で割合 p2 で起きるとき、各 n 回で p が alpha 以下になる確率。 */
export function power(p1: number, p2: number, n: number, alpha: number): number {
  const a = binomial(n, p1);
  const b = binomial(n, p2);
  const reject = rejectUpTo(n, alpha);
  let sum = 0;
  for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) if (Math.min(i, j) <= reject[i + j]) sum += a[i] * b[j];
  return sum;
}

/** 差を言えるのに要る、片方あたりの回数（その場面まで進んだ回数）。max 回でも足りなければ null。 */
export function requiredRuns(p1: number, p2: number, alpha: number, max = 100): number | null {
  if (Math.abs(p1 - p2) < 1e-9) return null;
  for (let n = 2; n <= max; n++) if (power(p1, p2, n, alpha) >= POWER) return n;
  return null;
}
