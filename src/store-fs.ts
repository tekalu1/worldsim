// 記録の置き場のディスク実装。名前は root からの相対（"/" 区切り）。
import fs from "node:fs";
import path from "node:path";
import type { RecordStore } from "./core/store.ts";

export function fsStore(root: string): RecordStore {
  const base = path.resolve(root);
  const at = (name: string) => path.join(base, ...name.split("/"));
  const read = (name: string): Buffer | undefined => {
    try {
      return fs.readFileSync(at(name));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  };
  const prepare = (name: string) => {
    const p = at(name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    return p;
  };
  return {
    label: base,
    readText: (name) => read(name)?.toString("utf8"),
    readBytes: read,
    write: (name, data) => fs.writeFileSync(prepare(name), data),
    append: (name, text) => fs.appendFileSync(prepare(name), text),
    ensureDir: (dir) => void fs.mkdirSync(at(dir), { recursive: true }),
    list: (dir) => (fs.existsSync(at(dir)) ? fs.readdirSync(at(dir)).sort() : []),
  };
}
