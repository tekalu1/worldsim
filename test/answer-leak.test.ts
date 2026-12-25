// 陽性対照（fixtures/control-app）の答えに特有の言葉が、評価役と人物の指示に入っていないかを見る。
// 指示の文を持つファイルは増えるので、src/ と workstation/ の全部を読む。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "../..");
const DIRS = ["src", "workstation"];
// 一般の言葉（「送信」「下書き」だけ）は数えない
const PHRASES = [
  "理由の分からない送信失敗",
  "エラーが発生しました",
  "申請一覧で状況を確認",
  "入力内容が消える",
  "空の申請フォーム",
  "内容を確認・修正",
  "送信完了に見える",
  "申請を送信しました",
  "下書き保存",
  "押せないように見える",
  "灰色",
  "この内容で申請を送信します",
  "総務ポータル",
  "備品申請",
  "陽性",
  "陰性",
  "control-app",
  "answers.md",
];
// AI に渡らないと確かめた所。compose.ts の control-app は、コンテナの中の置き場の名前
const NOT_SENT = new Set(["src/infra/compose.ts: control-app"]);

function leaks(root: string): string[] {
  const out: string[] = [];
  for (const dir of DIRS) {
    for (const name of fs.readdirSync(path.join(root, dir), { recursive: true, encoding: "utf8" })) {
      const file = path.join(root, dir, name);
      if (!/\.(ts|mjs|js|py)$/.test(name) || !fs.statSync(file).isFile()) continue;
      // 注釈は AI に渡らないので外す。言語ごとに分けるのは、指示の文の「# 見出し」の行を注釈と取り違えないため
      const comment = name.endsWith(".py") ? /^\s*#/ : /^\s*(\/\/|\*|\/\*)/;
      const text = fs
        .readFileSync(file, "utf8")
        .split(/\r?\n/)
        .filter((l) => !comment.test(l))
        .map((l) => l.replace(/\s\/\/\s.*$/, ""))
        .join("\n");
      for (const p of PHRASES) if (text.includes(p)) out.push(`${dir}/${name.replaceAll("\\", "/")}: ${p}`);
    }
  }
  return out.filter((hit) => !NOT_SENT.has(hit));
}

test("陽性対照の答えに特有の言葉が、評価役と人物の指示に入っていない", () => {
  assert.deepEqual(leaks(ROOT), []);
});

test("答えの漏れの検査は、言葉を入れると落ち、注釈は数えない", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-leak-"));
  try {
    for (const dir of DIRS) fs.mkdirSync(path.join(root, dir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "sub", "prompt.ts"), '/** 総務ポータル */\nconst p = `\n# 備品申請を確かめる\n`; // 灰色\n');
    fs.writeFileSync(path.join(root, "workstation", "view.py"), '# 陽性\nlabel = "下書き保存"\n');
    assert.deepEqual(leaks(root), ["src/sub/prompt.ts: 備品申請", "workstation/view.py: 下書き保存"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
