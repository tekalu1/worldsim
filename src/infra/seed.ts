// アプリを起こす前に、ボリュームへファイルを置く。コンテナは作ってあり（イメージの中身はボリュームに入っている）、
// まだ起こしていない状態で、別の使い捨てのコンテナ（外につながらない）から書く。
import path from "node:path";
import type { Seed } from "../parts/app.ts";

export interface SeedCopy {
  /** 置く元・置き先のボリュームの根（書くコンテナの中のパス）。 */
  src: string;
  root: string;
  path: string;
  into: boolean;
  /** into のときのファイル名。 */
  name: string;
  mtime?: string;
  owner?: string;
}

export const seedCopy = (s: Seed, src: string, root: string): SeedCopy => ({ src, root, path: s.path, into: s.into, name: path.basename(s.from), ...(s.mtime ? { mtime: s.mtime } : {}), ...(s.owner ? { owner: s.owner } : {}) });

/**
 * 書くコンテナで node -e に渡すもの。持ち主は指定が無ければ置き場の持ち主（アプリが直せるように）。
 * 置いたファイルと新しく作ったフォルダーの日時は、指定があればその日時、無ければ元の日時。
 */
export const SEED_SCRIPT = `
const fs = require("node:fs"), path = require("node:path");
for (const c of JSON.parse(process.argv[1])) {
  const st = fs.statSync(c.root);
  const [uid, gid] = c.owner ? c.owner.split(":").map(Number) : [st.uid, st.gid];
  const stamps = [];
  // イメージが置いたリンクをたどって別のボリュームへ書かない。
  const check = (p) => {
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("seed: リンクには書けない: " + p);
  };
  const mkdir = (d, src) => {
    if (d === c.root) return;
    mkdir(path.dirname(d), src);
    check(d);
    if (fs.existsSync(d)) return;
    fs.mkdirSync(d);
    stamps.push([d, src]);
  };
  const copy = (src, dst) => {
    if (fs.statSync(src).isDirectory()) {
      mkdir(dst, src);
      for (const n of fs.readdirSync(src)) copy(path.join(src, n), path.join(dst, n));
    } else {
      mkdir(path.dirname(dst), src);
      check(dst);
      fs.copyFileSync(src, dst);
      stamps.push([dst, src]);
    }
  };
  let dst = path.join(c.root, c.path);
  if (!fs.statSync(c.src).isDirectory() && (c.into || (fs.existsSync(dst) && fs.statSync(dst).isDirectory()))) dst = path.join(dst, c.name);
  copy(c.src, dst);
  // フォルダーの日時は、中を書き終えてから（深いものが先）
  for (const [p, src] of stamps.reverse()) {
    const when = c.mtime ? new Date(c.mtime) : fs.statSync(src).mtime;
    fs.chownSync(p, uid, gid);
    fs.utimesSync(p, when, when);
  }
}
`;
