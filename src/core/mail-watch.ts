// 人も Scenario も送っていないメール（アプリが自分で出す通知など）に気づいて、宛先の人を起こす。
// 人と Scenario が送ったメールは、送った所で mail_sent を残して起こしている。ここに残るのは、それ以外で届いた分だけ。
import type { Environment } from "./environment.ts";
import type { RunLog } from "./records.ts";

export interface MailWatchOptions {
  env: Pick<Environment, "mails"> & Partial<Pick<Environment, "mailBody">>;
  log: Pick<RunLog, "fact" | "facts">;
  authorOf?(body: string, actor: string): boolean;
  actorByAddress(address: string): string | undefined;
  wake(actorId: string, at: number): void;
}

export function mailWatch(o: MailWatchOptions) {
  const known = new Set<string>();
  let read = 0;
  return {
    /** 始めからあるメール（分岐では控えの中のメール）は、届いた知らせにしない。 */
    async prime(): Promise<void> {
      for (const m of await o.env.mails()) known.add(m.id);
    },
    /** 新しく届いていたら、事実に残して宛先の人を起こす。届いていたら true。 */
    async check(now: number): Promise<boolean> {
      for (; read < o.log.facts.length; read++) {
        const f = o.log.facts[read] as { type: string; mail_id?: string };
        if (f.type === "mail_sent" && f.mail_id) known.add(f.mail_id);
      }
      let arrived = false;
      // 古い順に残す（条件の判定は、事実の並びをメールの順番にする）
      const fresh = (await o.env.mails()).filter((m) => !known.has(m.id)).sort((a, b) => Date.parse(a.created) - Date.parse(b.created));
      for (const m of fresh) {
        known.add(m.id);
        arrived = true;
        const body = await o.env.mailBody?.(m.id);
        // 外部の通知は、直前の保存者と本文の署名が一致するときだけ結ぶ。
        const write = o.log.facts.findLast(f => f.type === "write_response");
        const author = body && write?.actor && write.t === now && o.authorOf?.(body, write.actor) ? write.actor : undefined;
        o.log.fact(now, "mail_sent", { by: "app", body, author, author_fact: author ? write?.id : undefined, from: m.from, to: m.to, cc: m.cc, subject: m.subject, mail_id: m.id });
        for (const address of [...m.to, ...(m.cc ?? [])]) {
          const id = o.actorByAddress(address);
          if (id) o.wake(id, now);
        }
      }
      return arrived;
    },
  };
}
