// Excel の中の XML を頭から順に読む。形は機械が書いた決まったものだけで、外の定義（DTD・実体）は見ない。

export interface Tag { /** 名前空間の印を除いた名前。 */ name: string; attrs: Record<string, string>; /** 中身の無い要素は、開くと閉じるの 2 回来る。 */ close: boolean }

const PART = /<!\[CDATA\[([\s\S]*?)\]\]>|<[!?][^>]*>|<(\/?)(?:[^\s/>:]+:)?([^\s/>:]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
const ATTR = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const CHARS: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const plain = (s: string) => (s.includes("&") ? s.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex, dec, name) => {
  const n = hex ? parseInt(hex, 16) : Number(dec);
  return name ? (CHARS[name] ?? all) : n <= 0x10ffff ? String.fromCodePoint(n) : "";
}) : s);

export function walk(xml: string, tag: (t: Tag) => void, text: (s: string) => void = () => {}): void {
  for (const m of xml.matchAll(PART)) {
    if (m[6] !== undefined) text(plain(m[6]));
    else if (m[1] !== undefined) text(m[1]);
    else if (m[3] !== undefined) {
      const attrs: Record<string, string> = {};
      if (m[4]) for (const a of m[4].matchAll(ATTR)) attrs[a[1]] = plain(a[2] ?? a[3]);
      const close = m[2] === "/";
      tag({ name: m[3], attrs, close });
      if (m[5] && !close) tag({ name: m[3], attrs, close: true });
    }
  }
}
