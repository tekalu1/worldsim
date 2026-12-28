// メモリの上だけで動く最小の実行環境。コンテナも画面も使わず、メールと共有フォルダーを持つ世界を立てる。
// 試験と、ほかのアプリの中に組み込むときの土台。画面や、mail・file 以外の出来事は、呼ぶ側が関数を足して持つ。
import type { Environment, FireResult, MailSummary, OutgoingMail, RunHandle, WorkstationPort, WorkstationResponse } from "./environment.ts";
import { worldTime, type ScenarioEvent, type World } from "./schema.ts";

export interface MemoryMail extends MailSummary {
  from_name?: string;
  text: string;
}

export interface MemoryEnvironmentOptions {
  /** 初めからあるファイル（絶対パス → 中身）。 */
  files?: Record<string, string>;
  /** fs.*・mail.* のほかの操作（browser.* など）。組み込む側のアプリが持つ。 */
  screen?: (workstationId: string, op: string, args: Record<string, any>) => Promise<{ ok: boolean; result?: unknown; error?: { code: string; message: string } }>;
  /** mail・file のほかの出来事を起こす関数（kind ごと）。 */
  events?: Record<string, (event: ScenarioEvent, run: RunHandle) => Promise<FireResult>>;
  /** 本文の {{service.<id>.url}} に入れる URL。 */
  serviceUrls?: Record<string, string>;
}

const fail = (code: string, message: string) => Object.assign(new Error(message), { code });

export class MemoryEnvironment implements Environment {
  readonly eventKinds: ReadonlySet<string>;
  readonly hasBrowser: boolean;
  readonly fileMap = new Map<string, string>();
  readonly inbox: MemoryMail[] = [];

  constructor(private readonly world: World, private readonly o: MemoryEnvironmentOptions = {}) {
    this.eventKinds = new Set(Object.keys(o.events ?? {}));
    this.hasBrowser = Boolean(o.screen);
    for (const [p, content] of Object.entries(o.files ?? {})) this.fileMap.set(p, content);
  }

  private now = Date.now;
  async start(run?: RunHandle): Promise<void> {
    if (run) this.now = () => worldTime(run.scenario.date!, run.now());
  }
  async stop(): Promise<void> {}

  serviceUrls(): Record<string, string> {
    return this.o.serviceUrls ?? {};
  }

  workstation(id: string): WorkstationPort {
    if (!this.world.infrastructure.workstations[id]) throw new Error(`未定義の workstation ${id}`);
    return {
      call: async (op, args = {}) => {
        const reply = (r: { ok: boolean; result?: any; error?: { code: string; message: string } }): WorkstationResponse => ({ ...r, events: [], ms: 0, rtt: 0 });
        try {
          if (op.startsWith("fs.") || op.startsWith("mail.") || op.startsWith("sys.")) return reply({ ok: true, result: this.run(id, op, args as any) });
          if (!this.o.screen) throw fail("NO_SCREEN", "この環境には画面がない");
          return reply(await this.o.screen(id, op, args as any));
        } catch (e) {
          return reply({ ok: false, error: { code: (e as { code?: string }).code ?? "ERROR", message: (e as Error).message } });
        }
      },
    };
  }

  private resolve(workstationId: string, p: string): string {
    const abs = p.startsWith("/") ? p : `/home/${workstationId}/${p.replace(/^~\/?/, "")}`;
    const out: string[] = [];
    for (const part of abs.split("/")) {
      if (part === "..") out.pop();
      else if (part && part !== ".") out.push(part);
    }
    return `/${out.join("/")}`;
  }

  private read(path: string): string {
    const v = this.fileMap.get(path);
    if (v === undefined) throw fail("ENOENT", `ファイルが無い: ${path}`);
    return v;
  }

  private under(dir: string): { path: string; size: number }[] {
    const prefix = `${dir.replace(/\/$/, "")}/`;
    return [...this.fileMap.keys()]
      .filter((p) => p.startsWith(prefix))
      .sort()
      .map((path) => ({ path, size: Buffer.byteLength(this.fileMap.get(path)!) }));
  }

  private run(ws: string, op: string, a: Record<string, any>): unknown {
    const at = (p: string) => this.resolve(ws, String(p));
    if (op === "sys.files_list") return { files: this.under(at(a.dir)) };
    if (op === "fs.ls") {
      const dir = at(a.path);
      const entries = new Map<string, { name: string; type: string; size: number }>();
      for (const f of this.under(dir)) {
        const [name, ...rest] = f.path.slice(dir.replace(/\/$/, "").length + 1).split("/");
        entries.set(name, rest.length ? { name, type: "dir", size: 0 } : { name, type: "file", size: f.size });
      }
      return { path: dir, entries: [...entries.values()] };
    }
    if (op === "fs.read") {
      const path = at(a.path);
      const text = this.read(path);
      const max = a.max ?? 8000;
      return { path, size: Buffer.byteLength(text), text: text.slice(0, max), truncated: text.length > max };
    }
    if (op === "fs.write") {
      const path = at(a.path);
      const before = this.fileMap.get(path);
      const text = (a.append ? (before ?? "") : "") + String(a.content ?? "");
      this.fileMap.set(path, text);
      return { path, bytes: Buffer.byteLength(text), created: before === undefined };
    }
    if (op === "fs.copy" || op === "fs.move") {
      const src = at(a.src);
      const dst = at(a.dst);
      const created = !this.fileMap.has(dst);
      this.fileMap.set(dst, this.read(src));
      if (op === "fs.move") this.fileMap.delete(src);
      return op === "fs.copy" ? { src, dst, created } : { src, dst };
    }
    if (op === "mail.list") {
      const messages = this.inbox
        .filter((m) => (!a.to || m.to.includes(a.to) || (m.cc ?? []).includes(a.to)) && (!a.from || m.from === a.from) && (!a.subject || m.subject.includes(a.subject)))
        .reverse();
      return { total: messages.length, messages: messages.slice(0, a.limit ?? 50).map(({ text: _text, ...m }) => m) };
    }
    if (op === "mail.read") {
      const m = this.inbox.find((x) => x.id === a.id);
      if (!m) throw fail("NOT_FOUND", `メールが無い: ${a.id}`);
      return { ...m, truncated: m.text.length > (a.max ?? 6000), text: m.text.slice(0, a.max ?? 6000), cc: m.cc ?? [], attachments: [] };
    }
    if (op === "mail.send") {
      const to = ([] as string[]).concat(a.to ?? []);
      return { id: this.put({ from: a.from, from_name: a.from_name, to, cc: a.cc, subject: a.subject ?? "", body: a.body ?? "" }), to };
    }
    throw fail("UNKNOWN_OP", `この環境に無い操作: ${op}`);
  }

  private put(m: OutgoingMail & { cc?: string[] }): string {
    const id = `m${this.inbox.length + 1}`;
    this.inbox.push({ id, from: m.from, from_name: m.from_name, to: m.to, cc: m.cc, subject: m.subject, text: m.body, created: new Date(this.now()).toISOString() });
    return id;
  }

  async deliverMail(mail: OutgoingMail): Promise<{ ok: boolean; id: string }> {
    return { ok: true, id: this.put(mail) };
  }

  async fire(event: ScenarioEvent, run: RunHandle): Promise<FireResult> {
    const handler = this.o.events?.[event.action.kind];
    return handler ? handler(event, run) : { ok: false, error: `この環境は ${event.action.kind} を起こせない` };
  }

  async mails(): Promise<MailSummary[]> {
    return this.inbox.map(({ text: _text, ...m }) => m);
  }

  async mailBody(id: string): Promise<string | undefined> {
    return this.inbox.find((m) => m.id === id)?.text;
  }

  async files(dir: string): Promise<{ path: string; size: number }[]> {
    return this.under(dir);
  }
}
