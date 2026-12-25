// workstation/atspi_dump.py の、値の無い入力欄の印（Phase 3e）の試験。
// pyatspi はデスクトップの箱の中にしか無いので、読み込みの要らない関数（empty_mark・edit_mark）だけを、ホストの python で確かめる。
// python が無い環境では飛ばす。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, test } from "node:test";

const dir = path.resolve(import.meta.dirname, "..", "..", "workstation");
const PY = ["python3", "python"].find((p) => spawnSync(p, ["--version"], { encoding: "utf8" }).status === 0);

function py(expr: string): unknown {
  const code = `import json, sys\nsys.path.insert(0, sys.argv[1])\nimport atspi_dump as d\nprint(json.dumps(${expr}, ensure_ascii=False))`;
  const r = spawnSync(PY!, ["-B", "-X", "utf8", "-c", code, dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

describe("atspi_dump の空の欄の印", { skip: PY ? false : "python が見つからない" }, () => {
  test("値の無い欄は（空）、薄い字だけの欄は案内を添える。ブラウザーと同じ言葉", () => {
    assert.equal(py(`d.edit_mark("text", True, "")`), " （空）");
    assert.equal(py(`d.edit_mark("entry", True, "   ")`), " （空）");
    assert.equal(py(`d.edit_mark("text", True, "", "例:  ノートPC 1台 ")`), " （空。薄い字で「例: ノートPC 1台」と表示）");
    assert.equal(py(`d.edit_mark("password text", True, "")`), " （空）");
    assert.ok(String(py(`d.empty_mark("あ" * 80)`)).includes(`「${"あ".repeat(60)}…」`));
  });

  test("値のある欄・入力できない文字・欄でない部品には付けない（値も出さない）", () => {
    assert.equal(py(`d.edit_mark("text", True, "遠藤 沙織")`), "");
    assert.equal(py(`d.edit_mark("password text", True, "••••••")`), "");
    assert.equal(py(`d.edit_mark("text", False, "")`), "");
    assert.equal(py(`d.edit_mark("push button", True, "")`), "");
  });
});
