// 記録の置き場の口。1 つの Run（または Compare）の成果物を、相対の名前（"/" 区切り）で読み書きする。
// 中核はファイルの場所を知らない。ディスクの実装は src/store-fs.ts、メモリの実装はここ。
// 口は同期にしている（Run の中の記録は順番どおりに書き足すため）。非同期の置き場に残すアプリは、メモリで走らせてから書き出す。
export interface RecordStore {
  /** 無ければ undefined。 */
  readText(name: string): string | undefined;
  readBytes(name: string): Uint8Array | undefined;
  write(name: string, data: string | Uint8Array): void;
  append(name: string, text: string): void;
  /** dir の直下の名前（無ければ空）。 */
  list(dir: string): string[];
  /** フォルダーを持つ置き場だけ。空でも見えるようにする。 */
  ensureDir?(dir: string): void;
  /** 人に見せる置き場の呼び名（パスなど）。 */
  readonly label: string;
}

export function readJson<T = any>(store: RecordStore, name: string): T | undefined {
  const s = store.readText(name);
  return s === undefined ? undefined : (JSON.parse(s) as T);
}

export function writeJson(store: RecordStore, name: string, value: unknown): void {
  store.write(name, JSON.stringify(value, null, 2) + "\n");
}

export function readJsonl<T = any>(store: RecordStore, name: string): T[] {
  return (store.readText(name) ?? "")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as T);
}

export class MemoryStore implements RecordStore {
  readonly label: string;
  readonly files = new Map<string, string | Uint8Array>();
  constructor(label = "memory") {
    this.label = label;
  }
  readText(name: string): string | undefined {
    const v = this.files.get(name);
    return v === undefined ? undefined : typeof v === "string" ? v : Buffer.from(v).toString("utf8");
  }
  readBytes(name: string): Uint8Array | undefined {
    const v = this.files.get(name);
    return v === undefined ? undefined : typeof v === "string" ? Buffer.from(v, "utf8") : v;
  }
  write(name: string, data: string | Uint8Array): void {
    this.files.set(name, data);
  }
  append(name: string, text: string): void {
    this.files.set(name, (this.readText(name) ?? "") + text);
  }
  list(dir: string): string[] {
    const prefix = dir === "" || dir === "." ? "" : dir.replace(/\/$/, "") + "/";
    const out = new Set<string>();
    for (const k of this.files.keys()) if (k.startsWith(prefix)) out.add(k.slice(prefix.length).split("/")[0]);
    return [...out].sort();
  }
}

/** 置き場の中の 1 つのフォルダーを、置き場として扱う。 */
export function subStore(store: RecordStore, dir: string): RecordStore {
  const at = (name: string) => (name === "" || name === "." ? dir : `${dir}/${name}`);
  return {
    // 呼び名は、元の置き場の区切りにそろえる（ディスクの置き場ならパスになる）
    label: `${store.label}${store.label.includes("\\") ? "\\" : "/"}${dir}`,
    readText: (name) => store.readText(at(name)),
    readBytes: (name) => store.readBytes(at(name)),
    write: (name, data) => store.write(at(name), data),
    append: (name, text) => store.append(at(name), text),
    list: (d) => store.list(at(d)),
  };
}
