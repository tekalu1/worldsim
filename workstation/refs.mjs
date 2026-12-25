// snapshot の ref の探し直しに使う、純粋な部分（ブラウザーに触らない）。agent.mjs が import し、ホスト側のテストも読む。
//
// aria-ref は「その瞬間の DOM 要素」への番号なので、アプリが要素を作り直す（再描画）と古い番号は何にも解決しなくなる。
// Actor は snapshot を見てから LLM の返事を待って押すので、その間に作り直されると、見えていたボタンを押せない。
// そうなったら、snapshot のときの役割 + 名前（+ 同じ名前の中での順番）で、今の画面から同じ要素を探し直す。

const SNAP_LINE = /^\s*- ([a-z]+)\b(?: "((?:[^"\\]|\\.)*)")?.*\[ref=((?:f\d+)?e\d+)\]/;

/** ai モードの snapshot から、ref → {role, name, nth} の表を作る。名前の無い要素（generic など）は name=null。 */
export function buildRefTable(raw) {
  const table = new Map();
  const seen = new Map();
  for (const line of String(raw).split("\n")) {
    const m = SNAP_LINE.exec(line);
    if (!m) continue;
    const [, role, rawName, ref] = m;
    let name = null;
    if (rawName !== undefined) {
      try {
        name = JSON.parse(`"${rawName}"`);
      } catch {
        name = rawName;
      }
    }
    let nth = 0;
    if (name) {
      const key = `${role}|${name}`;
      nth = seen.get(key) ?? 0;
      seen.set(key, nth + 1);
    }
    table.set(ref, { role, name, nth });
  }
  return table;
}

/**
 * 役割 + 名前で探し直したら n 個あった。どれを使うか（使えなければ null）。
 * 1 つなら迷わない。複数あるときは、snapshot のときの順番が今も有効なときだけ。
 */
export function pickRecovered(meta, n) {
  if (!meta?.name) return null;
  if (n === 1) return 0;
  if (n > 1 && meta.nth < n) return meta.nth;
  return null;
}
