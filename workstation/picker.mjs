// ブラウザーの「ファイルを選ぶ窓」。agent.mjs が import し、ホスト側のテストも読む。
//
// 窓は OS が出すので、画面の一覧にも写真にも写らない。開いたことを言葉で伝え、選ぶ・取り消すの 2 つの手で扱う。
// 選べるのは、その人が端末で見ている場所（自分のホームと共有フォルダー）にある物だけ。
import fs from "node:fs";
import path from "node:path";

const err = (code, message) => Object.assign(new Error(message), { code });

/** 窓の種類の呼び名。 */
const title = (w) => (w.folder ? "フォルダーを選ぶ窓" : w.multiple ? "ファイルを選ぶ窓（いくつでも選べる）" : "ファイルを 1 つ選ぶ窓");

/**
 * 選びたい場所を、実体のパスに直す。選べない物は理由をつけて断る。
 * home の直下の「.」で始まる物は、端末のアプリが自分のために置く設定・控えなので、窓には出ない。
 */
export function pickPaths(wanted, { folder, multiple }, { home, shared }) {
  const roots = [home, shared].filter((d) => fs.existsSync(d)).map((d) => fs.realpathSync(d));
  const [realHome] = roots;
  const visible = (real) => roots.some((r) => {
    const rel = path.relative(r, real);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return false;
    return r !== realHome || !rel.startsWith(".");
  });
  const picked = new Map();
  for (const w of [wanted].flat().map(String)) {
    const at = w === "~" ? home : w.startsWith("~/") ? path.join(home, w.slice(2)) : path.resolve(home, w);
    // 見えない場所は、有るか無いかも言わない
    if (![home, shared, ...roots].some((r) => at === r || at.startsWith(r + path.sep))) throw err("PICK_OUT_OF_REACH", `「${w}」は、この窓からは開けない場所です。選べるのは、自分のホームと共有フォルダーの中です`);
    let real;
    try { real = fs.realpathSync(at); } catch { throw err("PICK_NOT_FOUND", `「${w}」は見つかりません`); }
    if (!visible(real)) throw err("PICK_OUT_OF_REACH", `「${w}」は、この窓からは開けない場所です。選べるのは、自分のホームと共有フォルダーの中です`);
    const dir = fs.statSync(real).isDirectory();
    if (folder && !dir) throw err("PICK_WRONG_KIND", `開いているのはフォルダーを選ぶ窓です。「${w}」はファイルなので選べません`);
    if (!folder && dir) throw err("PICK_WRONG_KIND", `開いているのはファイルを選ぶ窓です。「${w}」はフォルダーなので選べません`);
    if (dir && real === realHome) throw err("PICK_OUT_OF_REACH", "ホームの全体は選べません。その中のフォルダーを選んでください");
    picked.set(real, { path: real, files: dir ? countFiles(real, visible, w) : 1 });
  }
  if (!picked.size) throw err("PICK_NOT_FOUND", "選ぶ物が書かれていません");
  if (picked.size > 1 && (folder || !multiple)) throw err("PICK_ONLY_ONE", `この窓で選べる${folder ? "フォルダー" : "ファイル"}は 1 つだけです`);
  return [...picked.values()];
}

/** フォルダーの中のファイルの数。見えない場所を指すリンクが混ざっていたら断る（中身ごとアプリに渡ってしまう）。 */
function countFiles(dir, visible, w) {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) {
      let real = null;
      try { real = fs.realpathSync(p); } catch {}
      if (!real || !visible(real) || fs.statSync(real).isDirectory()) throw err("PICK_OUT_OF_REACH", `「${w}」の中の「${e.name}」は、ほかの場所へのリンクなので、このフォルダーは選べません`);
    }
    n += e.isDirectory() ? countFiles(p, visible, w) : 1;
  }
  return n;
}

/** 端末に 1 つだけの「ファイルを選ぶ窓」。 */
export function createPicker(places) {
  let open = null;

  /** 開いている窓。種類は、アプリの欄の属性で決まる。ページを移って欄が無くなれば、窓も閉じている。 */
  const current = async () => {
    const w = open;
    if (!w) return null;
    try {
      w.folder = await w.chooser.element().evaluate((el) => Boolean(el.webkitdirectory));
    } catch {
      if (open === w) open = null;
    }
    return open;
  };

  return {
    /** ページごとに 1 回呼ぶ。 */
    watch(page) {
      page.on("filechooser", (chooser) => { open = { chooser, multiple: chooser.isMultiple(), folder: false }; });
    },
    isOpen: async () => (await current()) !== null,
    /** 押した手の返事に足す文。 */
    async opened() {
      const w = await current();
      return w ? `${title(w)}が開きました。` : "";
    },
    /** 画面の先頭に出す行。 */
    async line() {
      const w = await current();
      return w ? `［${title(w)}が手前に開いています。後ろの画面は押したり入力したりできません］` : "";
    },
    /** 窓が開いている間は、後ろの画面を触れない。 */
    async refuseBehind() {
      if (await current()) throw err("PICKER_OPEN", "ファイルやフォルダーを選ぶ窓が手前に開いています。選ぶ（pick_files）か取り消す（cancel_pick）までは、後ろの画面を操作できません");
    },
    /** 選んで決める。選べない物のときは、窓は開いたまま。 */
    async pick(wanted) {
      const w = await current();
      if (!w) throw err("NO_PICKER", "ファイルやフォルダーを選ぶ窓は開いていません");
      const picked = pickPaths(wanted, w, places);
      open = null;
      await w.chooser.setFiles(picked.map((p) => p.path), { timeout: 15000 });
      const names = picked.map((p) => `「${path.basename(p.path)}」`);
      if (w.folder) return `フォルダー${names[0]}を選びました（中のファイル ${picked[0].files} 個）。`;
      return `ファイル${names.join("")}を選びました。`;
    },
    /** 何も選ばずに閉じる。前に選んだ物はそのまま残り、アプリには取り消したことだけが伝わる。 */
    async cancel() {
      const w = await current();
      if (!w) throw err("NO_PICKER", "ファイルやフォルダーを選ぶ窓は開いていません");
      open = null;
      await w.chooser.element().evaluate((el) => { el.dispatchEvent(new Event("cancel", { bubbles: true })); });
      return `${w.folder ? "フォルダー" : "ファイル"}を選ぶ窓を、何も選ばずに閉じました。`;
    },
  };
}
