// ふつうのファイルを、人が見たとおりの文字と、元の場所にする所。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import zlib from "node:zlib";
import { checkQuotes, locate, type Source } from "../src/core/intake.ts";
import { pictureApart, readApart } from "../src/read/apart.ts";
import { dropRepeats, joinParts } from "../src/read/part.ts";
import { plainText, readFile, readPicture, UnreadError } from "../src/read-text.ts";
import { docx, para, pdf, png, table, xlsx, zip } from "./office-files.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-read-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const save = (name: string, body: string | Buffer) => {
  const f = path.join(dir, name);
  fs.writeFileSync(f, body);
  return f;
};
const read = async (name: string, body: string | Buffer) => {
  const { parts } = await readFile(save(name, body)), r = joinParts(parts);
  return { ...r, parts, at: (quote: string) => locate(r.text, quote, r.places)?.at };
};
const why = async (name: string, body: string | Buffer) => read(name, body).then(() => "読めた", (e) => {
  if (!(e instanceof UnreadError)) throw e;
  assert.match(e.message, /.。.|^空$/, "理由と、次にすることがある");
  return e.code;
});
const sjis = (hex: string) => Buffer.from(hex.replace(/ /g, ""), "hex");
/** 「会議室の予約は総務へ。」 */
const ROOM = sjis("89ef 8b63 8eba 82cc 975c 96f1 82cd 918d 96b1 82d6 8142");

test("Markdown・テキスト・CSV は、改行をそろえるほかは 1 字も変えない。場所は行だけ", async () => {
  const r = await read("a.md", "\uFEFF# 題\r\n\r\n| a |  b |\r\n会議室　を使う。 \n");
  assert.equal(r.text, "# 題\n\n| a |  b |\n会議室　を使う。 \n");
  assert.deepEqual([r.places, r.at("会議室")], [[], "4 行目"]);
});

test("Shift_JIS を読む。確かでない物は、文字化けのまま読まずに断る", async () => {
  assert.equal((await read("s.txt", Buffer.concat([ROOM, Buffer.from("\r\n10:00-11:00\r\n")]))).text, "会議室の予約は総務へ。\n10:00-11:00\n");
  assert.equal(plainText(sjis("fffe 1a4f 0a00")), "会\n", "印の付いた UTF-16");
  const bad = {
    "EUC-JP": sjis("b2f1 b5c4 bcbc a4ce cdbd ccf3 a4cf c1ed ccb3 a4d8 a1a3"),
    "簡体字（GBK）": sjis("bbe1 d2e9 cad2 d4a4 d4bc c7eb c1aa cfb5 d0d0 d5fe b2bf a1a3"),
    "西ヨーロッパ": Buffer.from("R\u00e9union \u00e0 14h, salle \u00e9lev\u00e9e", "latin1"),
    "途中で切れた": ROOM.subarray(0, 21),
    "文章ではない": Buffer.from([0x82, 0xcc, 0, 1, 2]),
    "半角のかなだけ": sjis("d4cf c0de 20 c0db b3"),
  };
  for (const [name, bytes] of Object.entries(bad)) assert.throws(() => plainText(bytes), { code: "encoding" }, name);
});

test("Excel: 人が見たとおりの値と、シートとセル", async () => {
  const r = await read("a.xlsx", xlsx([
    {
      name: "在庫", merges: ["B2:F2", "B5:B6", "D3:E3"], cells: {
        B2: "備品の一覧", D3: "4 月", F3: "備考", B4: "係", C4: "品名", D4: "日付", E4: "数",
        B5: { xml: 't="s"><v>0</v>' }, C5: "用紙", D5: { xml: 's="1"><v>46113</v>' }, E5: { xml: 's="2"><f>2*600</f><v>1200</v>' }, F5: { xml: 't="e"><v>#N/A</v>' },
        C6: "ペン", D6: { xml: 's="3"><v>46114</v>' }, E6: { xml: 's="4"><v>0.125</v>' }, F6: { xml: '><f>SUM(E5:E6)</f>' },
        B9: "締め切り", C9: { xml: 's="5"><v>0.4375</v>' }, D9: { xml: 't="b"><v>1</v>' }, E9: { xml: 's="6"><v>46115</v>' },
      },
    },
    { name: "メモ", cells: { A1: "棚 A に\n置く" } },
    { name: "選択肢", state: "hidden", cells: { A1: "はい" } },
  ], { formats: [14, "#,##0\"円\"", '[$-411]ggge"年"m"月"d"日"', "0.0%", "h:mm", "m/d(aaa)"], strings: ["<r><t>総</t></r><r><t>務</t></r><rPh sb=\"0\" eb=\"2\"><t>ソウム</t></rPh>"] }));
  assert.equal(r.text, `# 在庫

備品の一覧
|  |  | 4 月 | 4 月 | 備考 |
| 係 | 品名 | 日付 | 数 |
| 総務 | 用紙 | 2026/4/1 | 1,200円 | #N/A |
| 総務 | ペン | 令和8年4月2日 | 12.5% | =SUM(E5:E6) |

| 締め切り | 10:30 | TRUE | 4/3(金) |

# メモ

棚 A に 置く

（表示していないシートは読んでいない: 選択肢）
`);
  assert.deepEqual(["備品の一覧", "ペン | 令和8年", "10:30", "棚 A に"].map(r.at), ["シート「在庫」 B2", "シート「在庫」 C6", "シート「在庫」 C9", "シート「メモ」 A1"]);
  assert.match((await read("mac.xlsx", xlsx([{ name: "a", cells: { A1: { xml: 's="1"><v>44651</v>' }, A2: { xml: 's="2"><v>44651</v>' } } }], { formats: [14, 1], date1904: true }))).text, /2026\/4\/1\n44651/, "1904 年から数える日付");
});

test("長い表は、題の行を挟み直す。元の場所は変わらない", async () => {
  const cells = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [[`A${i + 2}`, `品物 ${i + 1}`], [`B${i + 2}`, i + 1]]).flat());
  const r = await read("long.xlsx", xlsx([{ name: "一覧", cells: { A1: "品名", B1: "在庫の数", ...cells } }]));
  assert.ok(r.text.split("| 品名 | 在庫の数 |").length > 2);
  assert.deepEqual([r.at("品名"), r.at("品物 180")], ["シート「一覧」 A1", "シート「一覧」 A181"]);
});

test("Word: 見出しと段落、結合した表", async () => {
  const r = await read("a.docx", docx([
    para("購入の手引", 1), para("総務係が受け取る。"), para("確認", 2), para("田中が見る。"),
    table([["係", "品名", "数"], [["総務", 1, "restart"], "用紙", "10"], [["", 1, "continue"], "ペン", "5"], [["合わせて 15 個", 3]]]), para("終わり。"),
  ].join("")));
  assert.equal(r.text, `# 購入の手引

総務係が受け取る。

## 確認

田中が見る。

| 係 | 品名 | 数 |
| 総務 | 用紙 | 10 |
| 総務 | ペン | 5 |
合わせて 15 個

終わり。
`);
  assert.deepEqual(["総務係が", "田中が", "ペン | 5"].map(r.at), ["「購入の手引」の 1 段落目", "「確認」の 1 段落目", "「確認」の 表 1 の 3 行目"]);
});

test("Word: 自動の番号を、数えて文字にする", async () => {
  const at = (level: number, text: string, id = 1) => `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${id}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
  const lvl = (i: number, kind: string, text: string, more = "") => `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${kind}"/>${more}<w:lvlText w:val="${text}"/></w:lvl>`;
  const numbering = `<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="7">${lvl(0, "japaneseCounting", "第%1章")}${lvl(1, "decimalFullWidth", "第%2条", '<w:lvlRestart w:val="0"/>')}${lvl(2, "aiueoFullWidth", "(%3)")}</w:abstractNum><w:abstractNum w:abstractNumId="8">${lvl(0, "bullet", "・")}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="7"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="8"/></w:num><w:num w:numId="3"><w:abstractNumId w:val="7"/><w:lvlOverride w:ilvl="2"><w:startOverride w:val="5"/></w:lvlOverride></w:num></w:numbering>`;
  const body = [at(0, "総則"), at(1, "目的"), at(2, "甲"), at(2, "乙"), at(1, "範囲"), at(2, "丙"), at(0, "手続"), at(1, "申請"), at(2, "丁", 3), at(0, "印だけ", 2)].join("");
  const r = await read("n.docx", docx(body, { rels: [["rId5", "numbering", "numbering.xml"]], files: { "word/numbering.xml": numbering } }));
  assert.deepEqual(r.text.split("\n").filter(Boolean), ["第一章 総則", "第１条 目的", "(ア) 甲", "(イ) 乙", "第２条 範囲", "(ア) 丙", "第二章 手続", "第３条 申請", "(オ) 丁", "- 印だけ"]);
});

test("PDF: 行と列、ページ、記入欄の値。文字の無いページは画像にする", async () => {
  const field = "/Annots[<</Type/Annot/Subtype/Widget/FT/Tx/T(a)/V<FEFF7530 4E2D>/Rect[120 696 300 712]/F 4>>]".replace(/ 4E2D/, "4E2D");
  const scan = zlib.deflateSync(Buffer.alloc(1_000_000, 200));
  const r = await read("a.pdf", pdf([
    { items: [[50, 800, "備品の購入"], [50, 780, "締め切りは水曜の"], [50, 766, "15 時。"], [50, 740, "品名"], [200, 740, "単価"], [50, 726, "\u2F64紙"], [200, 726, "2,400 円"], [50, 700, "記入者"]], dict: field },
    { image: scan }, {}, { items: [[50, 800, "3 枚目の後の文。"]] },
  ]));
  assert.equal(r.parts.length, 3, "何も無いページは数えない");
  assert.match(r.text, /締め切りは水曜の\n15 時。\n品名 {2}単価\n用紙 {2}2,400 円\n記入者 {2}田中/);
  assert.deepEqual([r.at("締め切りは水曜の 15 時"), r.at("3 枚目")], ["1 ページ 2 行目", "4 ページ 1 行目"]);
  assert.deepEqual(r.parts.map((p) => [p.at, p.picture]), [["1 ページ", undefined], ["2 ページ AI が写した文字の", "2"], ["4 ページ", undefined]]);
  const image = await readPicture(path.join(dir, "a.pdf"), "2");
  assert.equal(image.mediaType, "image/jpeg");
  assert.ok(Buffer.from(image.data, "base64").length > 1000);
});

test("文字起こし: 続けて話す間は 1 行。時刻は場所になる", async () => {
  const vtt = await read("a.vtt", "WEBVTT\n\nNOTE x\n\n1\n00:01.000 --> 00:03.000\n<v 田中 一郎>申込書は</v>\n\n2\n00:03.000 --> 00:05.000\n<v 田中 一郎>水曜までに出します。</v>\n\n01:00:07.500 --> 01:00:09.000 align:start\n<v 鈴木>はい。</v>\n");
  assert.equal(vtt.text, "田中 一郎: 申込書は 水曜までに出します。\n鈴木: はい。\n");
  assert.deepEqual(["申込書は水曜までに", "水曜までに", "はい"].map(vtt.at), ["00:00:01", "00:00:03", "01:00:07"]);
  const srt = await read("a.srt", "1\r\n00:00:01,000 --> 00:00:03,000\r\n田中: 在庫を\r\n数えます\r\n\r\n2\r\n00:00:04,000 --> 00:00:05,000\r\n鈴木: 田中: と書く\r\n");
  assert.equal(srt.text, "田中: 在庫を 数えます\n鈴木: 田中: と書く\n");
});

const mail = (o: { from?: string; date?: string; subject?: string; body: string; type?: string }) => `From: ${o.from ?? "田中 一郎 <tanaka@example.com>"}\r\nTo: soumu@example.com\r\nDate: ${o.date ?? "Fri, 3 Apr 2026 10:12:00 +0900"}\r\nSubject: ${o.subject ?? "用紙の発注"}\r\nContent-Type: ${o.type ?? "text/plain; charset=utf-8"}\r\n\r\n${o.body.replace(/\n/g, "\r\n")}\r\n`;

test("メール: だれから・いつ・件名。引用された前のやり取りは、元があれば数えない", async () => {
  const first = mail({ body: "用紙を 20 箱お願いします。\n金曜までに要ります。" });
  const reply = mail({ from: "鈴木 <suzuki@example.com>", date: "Fri, 3 Apr 2026 11:00:00 +0900", subject: "Re: 用紙の発注", body: "承知しました。\n月曜に届きます。\n\n2026年4月3日(金) 10:12 田中 一郎 <tanaka@example.com>:\n\n> 用紙を 20 箱お願いします。\n> 金曜までに要ります。" });
  const outlook = mail({ date: "Fri, 3 Apr 2026 12:00:00 +0900", subject: "Re: Re: 用紙の発注", body: "助かります。\n\n-----Original Message-----\nFrom: 鈴木 <suzuki@example.com>\nSent: Friday, April 3, 2026 11:00 AM\nTo: 田中 一郎\nSubject: Re: 用紙の発注\n\n承知しました。\n月曜に届きます。\n\n> 用紙を 20 箱お願いします。\n> 金曜までに要ります。" });
  const box = [first, reply, outlook].map((m, i) => `From x@example.com Fri Apr  3 1${i}:12:00 2026\r\n${m}\r\n`).join("");
  const { parts } = await readFile(save("a.mbox", box)), { text, places } = joinParts(dropRepeats([parts])[0]);
  assert.equal(text.split("用紙を 20 箱お願いします").length, 2, "前のやり取りは 1 度だけ");
  assert.equal(text.split("月曜に届きます").length, 2);
  assert.equal(locate(text, "月曜に届きます", places)?.at, "メール 2 通目（鈴木、2026-04-03 11:00、「Re: 用紙の発注」） 7 行目");
  // 何度も出る行は、一緒に引いた文に近い所を指す
  const source: Source = { id: "s1", title: "a.mbox", type: "mail", at: "", got_by: "person", about: "own", use: "inside", date: null, sha256: "", chars: 0 };
  const [claim] = checkQuotes([{ source: "s1", kind: "message", text: "", quotes: ["差出人: 田中 一郎", "助かります。"] }], [source], new Map([["s1", text]]), new Map([["s1", places]]));
  assert.deepEqual(claim.from.map((f) => f.at.slice(0, 8)), ["メール 3 通目", "メール 3 通目"]);
  // 元のメールが資料に無ければ、そこにしか無い話なので残す
  const alone = await read("b.eml", outlook), kept = joinParts(dropRepeats([alone.parts])[0]);
  assert.match(kept.text, /月曜に届きます/);
  assert.match(locate(kept.text, "用紙を 20 箱", kept.places)!.at, /が引用した前のメール \d+ 行目$/);
  // 本文にある案内の並びは、引用ではない
  const notice = await read("n.eml", mail({ body: "打ち合わせをします。\n日時: 2026/5/7 13:30\n場所: 大会議室\n連絡先: tanaka@example.com\n資料を持ってきてください。" }));
  assert.match(notice.at("資料を持って")!, /」） 10 行目$/);
  // 間に挟んだ短い引用は、何への返事かが分かるように残す
  const aside = await read("c.eml", mail({ body: "> 金曜までに要ります。\n月曜になります。\n> 箱の数は？\n20 箱です。" }));
  assert.equal(joinParts(dropRepeats([aside.parts, (await read("d.eml", first)).parts])[0]).text.split("\n").filter((l) => l.startsWith(">")).length, 2);
});

test("メール: HTML だけの物・Shift_JIS や JIS の物・添付", async () => {
  const html = await read("h.eml", mail({ type: "text/html; charset=utf-8", body: "<style>p{}</style><p>数は<b>20</b>箱&nbsp;です。</p><img src=\"http://127.0.0.1:9/x.png\"><table><tr><td>品名</td><td>数</td></tr></table><blockquote>前の話</blockquote><script>x()</script>" }));
  assert.match(html.text, /数は20箱 です。\n\| 品名 \| 数 \|\n> 前の話\n$/);
  const raw = Buffer.concat([Buffer.from(mail({ type: "text/plain; charset=shift_jis", body: "" }).trimEnd() + "\r\n\r\n"), ROOM]);
  assert.match((await read("s.eml", raw)).text, /会議室の予約は総務へ。/);
  const part = (name: string, body: Buffer) => `--b\r\nContent-Type: application/octet-stream; name="${name}"\r\nContent-Disposition: attachment; filename="${name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${body.toString("base64")}\r\n`;
  const r = await read("t.eml", mail({ type: 'multipart/mixed; boundary="b"', body: `--b\nContent-Type: text/plain; charset=utf-8\n\n一覧を送ります。\n${part("list.xlsx", xlsx([{ name: "在庫", cells: { B3: "用紙 10 箱" } }]))}${part("x.zip", Buffer.from("x"))}${part("scan.png", png(40, 40))}--b--` }));
  assert.match(r.text, /添付: list\.xlsx、x\.zip（読めない: まだ読めない種類（.*）、scan\.png\n/);
  assert.equal(r.at("用紙 10 箱"), "メール（田中 一郎、2026-04-03 10:12、「用紙の発注」）の添付「list.xlsx」 シート「在庫」 B3");
  const ref = r.parts.find((p) => p.picture)!.picture!;
  assert.equal((await readPicture(path.join(dir, "t.eml"), ref)).mediaType, "image/png");
});

test("画像: 読む段で写す印だけを返し、大きい物は縮めて渡す", async () => {
  assert.deepEqual((await read("a.png", png(40, 30))).parts, [{ text: "", at: "AI が写した文字の", line: true, picture: "whole" }]);
  save("big.png", png(3000, 1000));
  const small = Buffer.from((await readPicture(path.join(dir, "big.png"), "whole")).data, "base64");
  assert.ok(small.includes(Buffer.from([0x03, 0x35])) || small.length < 60_000);
});

test("悪いファイルは、理由を付けて断る。外へつながず、中の物を動かさない", async (t) => {
  let hits = 0;
  const server = http.createServer((_, res) => (hits++, res.end("x"))).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/x`;
  const word = docx(para("本文。")), book = xlsx([{ name: "a", cells: { A1: "x" } }]), doc = pdf([{ items: [[50, 800, "本文。"]] }]);
  const ole = Buffer.concat([Buffer.from("d0cf11e0a1b11ae1", "hex"), Buffer.alloc(600)]);
  const cases: [name: string, body: Buffer | string, code: string][] = [
    ["空.docx", "", "empty"],
    ["鍵.docx", Buffer.concat([ole, Buffer.from("EncryptedPackage", "utf16le")]), "locked"],
    ["鍵.xlsx", zip({ "xl/workbook.xml": "x" }, { flags: 1 }), "locked"],
    ["古い.xlsx", ole, "old"],
    ["切れた.docx", word.subarray(0, word.length - 200), "broken"],
    ["切れた.xlsx", book.subarray(0, 400), "broken"],
    ["切れた.pdf", doc.subarray(0, doc.length - 300), "broken"],
    ["切れた.png", png(40, 40).subarray(0, 60), "broken"],
    ["切れた.eml", mail({ type: 'multipart/mixed; boundary="b"', body: "--b\nContent-Type: text/plain\n\n途中" }), "broken"],
    ["中身は Excel.docx", book, "kind"],
    ["中身は文章.pdf", "ただの文章。", "kind"],
    ["中身は文章.png", "ただの文章。".repeat(9), "kind"],
    ["中身は文章.vtt", "ただの文章。", "kind"],
    ["中身は PDF.eml", doc, "kind"],
    ["膨らむ.docx", zip({ "word/document.xml": Buffer.alloc(320 * 1024 * 1024) }, { size: 10 }), "too_big"],
    ["大きな画像.png", png(60_000, 60_000), "too_big"],
    ["写真.heic", "x", "kind"],
  ];
  for (const [name, body, code] of cases) assert.equal(await why(name, body), code, name);

  // 外を指す画像・ひな形、埋め込んだ物、実体を膨らませる定義、開くと動く台本
  const drawing = `<w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="p" descr="棚の写真"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:link="rId9"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  const reach = await read("外.docx", docx(para("本文。") + drawing, { rels: [["rId9", "image", url, true], ["rId8", "attachedTemplate", url, true], ["rId7", "oleObject", "embeddings/x.bin"]], files: { "word/embeddings/x.bin": "MZ" } }));
  assert.match(reach.text, /本文。/);
  assert.ok(["broken", "読めた"].includes(await why("定義.docx", docx(para("本文。"), { head: `<!DOCTYPE x [<!ENTITY a "${"a".repeat(99)}">${Array.from({ length: 9 }, (_, i) => `<!ENTITY a${i} "${`&a${i ? i - 1 : ""};`.repeat(20)}">`).join("")}<!ENTITY o SYSTEM "${url}">]>` }))));
  await read("外.xlsx", xlsx([{ name: "a", cells: { A1: { xml: `t="str"><f>WEBSERVICE("${url}")</f><v>前の値</v>` } } }], { files: { "xl/externalLinks/externalLink1.xml": url } }));
  const active = await read("動く.pdf", pdf([{ items: [[50, 800, "本文。"]], dict: `/Annots[<</Type/Annot/Subtype/Link/Rect[0 0 9 9]/A<</S/URI/URI(${url})>>>>]` }], { catalog: `/OpenAction<</S/JavaScript/JS(app.launchURL\\("${url}"\\);)>>` }));
  assert.match(active.text, /本文。/);
  await read("外.eml", mail({ type: "text/html", body: `<img src="${url}"><link rel=stylesheet href="${url}"><p>本文。</p>` }));
  assert.equal(hits, 0);
});

test("時間とメモリには上限があり、超えた 1 件だけが止まる", async () => {
  const doc = pdf([{ items: [[50, 800, "本文。"]] }]);
  await assert.rejects(readApart(".pdf", doc, { ms: 1, mb: 1500 }), { code: "too_big" });
  const heavy = xlsx([{ name: "a", cells: Object.fromEntries(Array.from({ length: 60_000 }, (_, i) => [`A${i + 1}`, `値 ${i}`])) }]);
  await assert.rejects(readApart(".xlsx", heavy, { ms: 60_000, mb: 24 }), { code: "too_big" });
  assert.equal((await readApart(".pdf", doc))[0].text.trim(), "本文。", "次の 1 件は読める");
  await assert.rejects(pictureApart(".pdf", doc, "9"), { code: "broken" });
});
