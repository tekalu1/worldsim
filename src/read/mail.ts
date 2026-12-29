// メール（.eml・.mbox）。だれから・いつ・件名を頭に出し、引用された前のやり取りは、新しい発言と分ける。添付も、読める種類なら読む。
import path from "node:path";
import PostalMime, { type Address, type Attachment } from "postal-mime";
import { htmlBlocks } from "./html.ts";
import { pictureOf, readBytes } from "./kinds.ts";
import { lineOf, rowsOf } from "./table.ts";
import { broken, squeeze, unlike, UnreadError, within, type Part, type Picture } from "./part.ts";

/** 添付のメールの、そのまた添付をたどる深さ。 */
const DEEP = 3;
/** 返事の間に挟んだ引用は、これより短ければ、何への返事かが分かるように残す（行）。 */
const ASIDE = 5;

interface Letter { raw: Buffer; at: string; head: string; body: string; files: Attachment[]; cut: boolean }

/** 1 通ずつに切る。1 通だけのファイルなら 1 つ。 */
function letters(bytes: Buffer): Buffer[] {
  const raw = bytes.toString("latin1");
  if (!raw.startsWith("From ")) {
    if (!/^(?:\uFEFF|\xEF\xBB\xBF)?\s*[\x21-\x39\x3b-\x7e]+:/.test(raw.slice(0, 1000)) || bytes.subarray(0, 1000).includes(0)) throw unlike();
    return [bytes];
  }
  const starts = [...raw.matchAll(/(?:^|\r?\n\r?\n)From [^\r\n]*\d:\d\d[^\r\n]*\r?\n/g)].map((m) => ({ from: m.index, to: m.index + m[0].length }));
  if (!starts.length) throw unlike();
  return starts.map((s, i) => Buffer.from(raw.slice(s.to, starts[i + 1]?.from).replace(/^>(>*From )/gm, "$1"), "latin1"));
}

/** 送った人の時計で出す。世界時で書いてあれば、この PC の時計に直す（メールのアプリの見え方と同じ）。 */
function when(iso: string | undefined, header: string | undefined): string {
  const t = Date.parse(iso ?? "");
  if (Number.isNaN(t)) return "";
  const m = /([+-])(\d\d)(\d\d)\b/.exec(header ?? ""), own = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  return new Date(t + (own || -new Date(t).getTimezoneOffset()) * 60_000).toISOString().slice(0, 16).replace("T", " ");
}

const full = (a: Address): string => (a.group ? `${a.name}: ${a.group.map(full).join("、")}` : a.name && a.name !== a.address ? `${a.name} <${a.address}>` : a.address || a.name);
const all = (xs?: Address[]) => (xs ?? []).map(full).join("、");

/** HTML だけのメールを、文だけのメールと同じ形にする。引用は「> 」。 */
const fromHtml = (html: string) => htmlBlocks(html).map((b) => {
  const text = "rows" in b ? rowsOf(b.rows, () => 0).map((r) => lineOf(r.cells.map((c) => c.text))).join("\n") : b.text;
  return b.quote ? text.replace(/^/gm, `${">".repeat(b.quote)} `) : text;
}).join("\n");

async function letter(raw: Buffer, no: string): Promise<Letter> {
  const m = await PostalMime.parse(raw, { forceRfc822Attachments: true, attachmentEncoding: "arraybuffer" }).catch(() => {
    throw broken();
  });
  const header = (k: string) => m.headers.find((h) => h.key === k)?.value;
  const boundary = /^multipart\/[^;]+;.*?boundary=(?:"([^"]+)"|([^\s;]+))/is.exec(header("content-type") ?? ""), at = when(m.date, header("date")), subject = m.subject?.trim() || "件名なし";
  const from = m.from?.name || m.from?.address || "差出人なし";
  const lines = [["差出人", m.from ? full(m.from) : ""], ["宛先", all(m.to)], ["写し", all(m.cc)], ["日時", at], ["件名", subject]].filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
  return {
    raw, at: `メール${no}（${[from, at, `「${subject}」`].filter(Boolean).join("、")}）`, head: lines.join("\n"),
    body: (m.text?.trim() ? m.text : fromHtml(m.html ?? "")).replace(/\r\n?/g, "\n").replace(/[ \t\u00a0]+$/gm, "").trim(),
    // 本文の中に貼った画像（署名の印など）は、添付に数えない
    files: m.attachments.filter((a) => !(a.contentId && a.mimeType.startsWith("image/") && (a.related || a.disposition !== "attachment"))),
    cut: !!boundary && !raw.includes(`--${boundary[1] ?? boundary[2]}--`, 0, "latin1"),
  };
}

const depth = (l: string) => /^\s*((?:>\s?)+)/.exec(l)?.[1].replace(/\s/g, "").length ?? 0;
const FIELD = /^[^\s:：>][^:：>]{0,20}[:：]\s*\S/;
/** メールのアプリが、前のメールの頭に書く差出人の欄。本文にある「日時: 」「場所: 」の案内と分ける。 */
const SENDER = /^(?:from|差出人|送信者|発信者)\s*[:：]/i;

/** 本文を、書いた人の言葉と、引用に分ける。引用は、前のメール 1 通ごと。見るのは「>」と、前のメールの頭の形だけ。 */
function split(body: string): { text: string; old?: string[] }[] {
  const lines = body.split("\n"), out: { lines: string[]; depth: number; said: string[] }[] = [];
  let below = 0;
  for (let i = 0; i < lines.length; i++) {
    const plain = lines[i].replace(/^[\s>]+/, ""), inner = depth(lines[i]);
    // 前のメールの頭: 差出人の欄から、「名前: 値」が 3 行以上続き、時刻がある
    let end = i;
    const bare = (k: number) => lines[k]?.replace(/^[\s>*]+/, "").replace(/\*+/g, "") ?? "";
    if (SENDER.test(bare(i))) while (end < lines.length && FIELD.test(bare(end))) end++;
    const isHead = end - i >= 3 && /\d:\d\d/.test(lines.slice(i, end).join("\n"));
    // 引用のすぐ前の「〜さんは書きました:」
    const next = lines.slice(i + 1, i + 4).find((l) => l.trim()), lead = !!plain && depth(next ?? "") > inner && /[:：]\s*$/.test(lines[i + 1]?.trim() && depth(lines[i + 1]) === inner ? lines[i + 1] : plain) && /[\d@]/.test(plain);
    if (isHead) {
      const before = out.at(-1), rule = before?.lines.findLastIndex((l) => l.trim()) ?? -1;
      const line = rule >= 0 && /^[\s>]*[-_=]{3,}/.test(before!.lines[rule]) ? before!.lines.splice(rule) : []; // 「-----Original Message-----」などの区切り
      below++;
      out.push({ lines: [...line, ...lines.slice(i, end)], depth: below + inner, said: [] });
      i = end - 1;
      continue;
    }
    const d = below + inner + (lead ? 1 : 0), last = out.at(-1);
    if (!last || (last.depth !== d && lines[i].trim())) out.push({ lines: [lines[i]], depth: d, said: [] });
    else last.lines.push(lines[i]);
    if (d && !lead && plain && !/^[-_=]{3,}/.test(plain)) out.at(-1)!.said.push(squeeze(plain));
  }
  const lastOwn = out.findLastIndex((s) => !s.depth && s.lines.some((l) => l.trim()));
  return out.map((s, i) => ({ text: s.lines.join("\n"), ...(s.depth ? { old: i < lastOwn && s.said.length <= ASIDE ? [] : s.said } : {}) }));
}

const nested = (a: Attachment) => ({ name: a.filename ?? (a.mimeType === "message/rfc822" ? "転送されたメール.eml" : "名前なし"), bytes: Buffer.from(a.content as ArrayBuffer) });

export async function read(bytes: Buffer, deep = 0): Promise<Part[]> {
  const raws = letters(bytes), parts: Part[] = [];
  for (const [i, raw] of raws.entries()) {
    const m = await letter(raw, raws.length > 1 ? ` ${i + 1} 通目` : "");
    if (m.cut && raws.length === 1) throw broken();
    const files: { name: string; parts: Part[]; why?: string }[] = [];
    for (const [k, a] of m.files.entries()) {
      const { name, bytes: inside } = nested(a), ext = path.extname(name).toLowerCase();
      try {
        if (deep >= DEEP) throw new UnreadError("too_big", "添付の中の添付が深すぎる");
        const got = await readBytes(ext, inside, deep + 1);
        files.push({ name, parts: within(`${m.at}の添付「${name}」`, got).map((p) => (p.picture ? { ...p, picture: `${i}/${k}/${p.picture}` } : p)) });
      } catch (e) {
        if (!(e instanceof UnreadError)) throw e;
        files.push({ name, parts: [], why: e.message.split("。")[0] });
      }
    }
    const list = files.map((f) => (f.why ? `${f.name}（読めない: ${f.why}）` : f.name)).join("、");
    if (parts.length) parts.push({ ...parts.at(-1)!, text: "\n\n", picture: undefined, quoted: undefined });
    parts.push({ text: `${m.head}${list ? `\n添付: ${list}` : ""}${m.cut ? "\n（このメールは途中で切れている）" : ""}\n\n`, at: m.at, line: true });
    for (const s of split(m.body)) {
      if (!s.text.trim()) continue;
      parts.push({ text: `${s.text}\n`, at: s.old ? `${m.at}が引用した前のメール` : m.at, line: true, ...(s.old?.length ? { quoted: s.old } : {}) });
    }
    for (const f of files) if (f.parts.length) parts.push({ ...parts.at(-1)!, text: "\n", picture: undefined, quoted: undefined }, { text: `添付「${f.name}」\n\n`, at: `${m.at}の添付「${f.name}」`, line: true }, ...f.parts);
  }
  return parts;
}

export async function picture(bytes: Buffer, ref: string): Promise<Picture> {
  const [i, k, ...rest] = ref.split("/"), { name, bytes: inside } = nested((await letter(letters(bytes)[Number(i)], "")).files[Number(k)]);
  return pictureOf(path.extname(name).toLowerCase(), inside, rest.join("/"));
}
