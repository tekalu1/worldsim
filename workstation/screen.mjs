// 画面の見え方と、操作の結果の正直さ。agent.mjs が import し、ホスト側のテストも読む。
//
// ariaSnapshot は DOM の木をそのまま文字にするので、人が目で見る画面とずれる所がある。
//  - モーダルの窓（showModal の dialog・aria-modal の窓と後ろの幕）が開いていても、後ろの画面が同じ並びで出る。
//    人には「手前に窓があり、後ろは覆われていて触れない」と見えている。
//  - inert の部分も、ふつうの部品として番号付きで出る。
//  - 空の入力欄の薄い字の案内（::before の content）が、中身の text として出る。
//  - 値の無い欄は「- textbox "件名"」とだけ出て、空なのか中身が読めないだけなのかが分からない（人には空の枠が見えている）。
//  - 出て数秒で消える知らせ（role=status など）は、次に見たときにはもう無い。
// ここでは、人が見て分かる事実だけを足し・直す（どうすればよいかは書かない）。
//
// 操作も、Playwright は inert の欄への fill を「成功」で返す（文字はどこにも入らない）。
// 押す・入れる前に相手の状態を確かめ、入れた後は欄の中身を読み直して、事実のとおりに返す。

/**
 * 画面が変わったかを見る目印: 目に見える見出し・押せる物・窓・知らせの名前（ページの中で走る）。
 * 文の中の数字だけの変化は拾わない。ariaSnapshot は使わない（取り直すと、人が見ている画面の番号が無効になる）。
 */
export function screenMarks() {
  const q = "h1,h2,h3,h4,h5,h6,button,a[href],summary,dialog[open],[role=heading],[role=button],[role=link],[role=tab],[role=dialog],[role=alertdialog],[role=alert],[role=menuitem]";
  const marks = [...document.querySelectorAll(q)]
    .filter((e) => e.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
    .map((e) => `${e.getAttribute("role") || e.localName} ${(e.getAttribute("aria-label") || e.innerText || e.title || "").replace(/\s+/g, " ").trim().slice(0, 80)}${e.disabled ? " x" : ""}`);
  return [location.href, ...marks].join("\n");
}

/**
 * ページの中で走る関数（page.evaluate / locator.evaluate に渡す）。外の変数は使えないので、全部この中に置く。
 * page.evaluate(screenProbe, req) では a = req、locator.evaluate(screenProbe, req) では a = 要素・b = req。
 */
export function screenProbe(a, b) {
  const el0 = a && typeof a === "object" && a.nodeType === 1 ? a : null;
  const req = (el0 ? b : a) ?? {};
  const VW = innerWidth;
  const VH = innerHeight;
  const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  const cut = (s, n = 60) => {
    const t = norm(s);
    return t.length > n ? `${t.slice(0, n)}…` : t;
  };

  function shown(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const st = getComputedStyle(el);
    return st.visibility !== "hidden" && st.display !== "none" && Number(st.opacity) !== 0;
  }

  /** 空の欄に薄く出る案内（名前ではない）。日付・時刻の欄は書式が薄い字で出る。 */
  function placeholderText(el) {
    const temporal = { date: "年/月/日", time: "--:--", month: "----年--月", "datetime-local": "年/月/日 --:--" };
    return norm(el?.getAttribute?.("placeholder") || el?.getAttribute?.("aria-placeholder") || (el?.matches?.("input") ? temporal[el.type] : "") || "");
  }

  /** 表の中の欄を、人が見て分かる見出しで呼ぶ（上の列見出し、無ければ左の行見出し）。横にまたがる見出しは区切りの題なので使わない。 */
  function tableLabel(el) {
    const cell = el.closest?.("td,th");
    const row = cell?.parentElement;
    const table = el.closest?.("table");
    if (!cell || !row || !table) return "";
    const rows = [...table.rows];
    const ri = rows.indexOf(row);
    let ci = 0;
    for (const c of row.cells) {
      if (c === cell) break;
      ci += Math.max(1, c.colSpan || 1);
    }
    for (let r = ri - 1; r >= 0; r--) {
      let pos = 0;
      for (const c of rows[r].cells) {
        const span = Math.max(1, c.colSpan || 1);
        if (c.tagName === "TH" && span === 1 && ci === pos && norm(c.textContent)) return cut(c.textContent);
        pos += span;
      }
    }
    for (const c of [...row.cells].slice(0, ci).reverse()) {
      if (c.tagName === "TH" && norm(c.textContent)) return cut(c.textContent);
    }
    return "";
  }

  /** 文字を入れる欄か。欄の中身は値であって名前ではない。 */
  function textField(el) {
    const tag = el?.tagName?.toLowerCase?.() ?? "";
    const role = el?.getAttribute?.("role") || "";
    return Boolean(el?.isContentEditable || tag === "textarea" || (tag === "input" && !/^(button|submit|reset|checkbox|radio|file|image|range|color)$/.test(el.type)) || role === "textbox" || role === "combobox" || role === "searchbox");
  }

  /** 人が見てその部品をどう呼ぶか（見出し・ラベル・中の文字）。薄い字の案内は名前ではないのでここでは使わない。 */
  function label(el) {
    if (!el) return "";
    const by = el.getAttribute?.("aria-labelledby");
    if (by) {
      const t = by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
      if (norm(t)) return cut(t);
    }
    const al = el.getAttribute?.("aria-label");
    if (norm(al)) return cut(al);
    if (el.labels?.length && norm(el.labels[0].textContent)) return cut(el.labels[0].textContent);
    // 表の見出しで呼ぶのは入力の欄だけ（表の中のボタンは、ボタンの字で呼ぶ）
    const input = textField(el) || el.matches?.("select");
    const tableName = input ? tableLabel(el) : "";
    if (tableName) return tableName;
    // 中の字で呼ぶ部品では、説明（title）はアイコンだけのときなどに使う。
    if (!input && el.matches?.("button,a[href],summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch]")) {
      const text = cut(el.innerText ?? el.textContent);
      if (text) return text;
    }
    const h = el.querySelector?.("h1,h2,h3,h4,[role=heading]");
    if (h && norm(h.textContent)) return cut(h.textContent);
    const title = el.getAttribute?.("title");
    if (norm(title)) return cut(title);
    // 書き込む欄と選択の一覧の中の字は値であって、名前ではない
    if (el.matches?.("textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox]")) return "";
    return cut(el.innerText ?? el.textContent);
  }

  function colorOf(c) {
    const m = /rgba?\(([^)]+)\)/.exec(String(c ?? ""));
    if (!m) return { alpha: 0, light: false };
    const p = m[1].split(/[\s,/]+/).filter(Boolean);
    const num = (x) => (String(x).endsWith("%") ? Number.parseFloat(x) / 100 : Number(x));
    const alpha = p.length >= 4 ? num(p[3]) : 1;
    const lum = (Number(p[0]) + Number(p[1]) + Number(p[2])) / 3;
    return { alpha: Number.isFinite(alpha) ? alpha : 0, light: lum > 160 };
  }

  function looks(el, pseudo) {
    const st = getComputedStyle(el, pseudo);
    const c = colorOf(st.backgroundColor);
    const bf = st.backdropFilter || st.webkitBackdropFilter || "none";
    return { alpha: c.alpha, light: c.light, blur: bf !== "none" && /blur/.test(bf) };
  }

  function hitRoot(el) {
    const root = el.getRootNode?.();
    return root && typeof root.elementFromPoint === "function" ? root : document;
  }

  function interactiveOutside(cover, dlg) {
    for (const x of cover.querySelectorAll("a[href],button,input,textarea,select,[tabindex],[contenteditable]")) {
      if (!dlg.contains(x) && shown(x)) return true;
    }
    return false;
  }

  /** aria-modal の窓の外側を、押せる部品を持たない「幕」が覆っているか。覆っていれば幕の見た目を返す。 */
  function coverOutside(dlg) {
    const r = dlg.getBoundingClientRect();
    let total = 0;
    let covered = 0;
    let cover = null;
    for (const fx of [0.03, 0.27, 0.5, 0.73, 0.97]) {
      for (const fy of [0.03, 0.27, 0.5, 0.73, 0.97]) {
        const x = fx * VW;
        const y = fy * VH;
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) continue;
        total++;
        const h = document.elementFromPoint(x, y);
        if (!h) continue;
        if (dlg.contains(h)) {
          covered++;
          cover = cover ?? dlg;
          continue;
        }
        // 幕 = 画面のほぼ全体に広がり、窓の外に押せる部品を持たない要素（アプリ全体の枠は、後ろの部品を持つので幕ではない）
        let c = h;
        while (c && c !== document.body && c !== document.documentElement) {
          const cr = c.getBoundingClientRect();
          if (cr.width >= VW * 0.85 && cr.height >= VH * 0.85) break;
          c = c.parentElement;
        }
        if (c && c !== document.body && c !== document.documentElement && !interactiveOutside(c, dlg)) {
          covered++;
          cover = cover && cover !== dlg ? cover : c;
        }
      }
    }
    if (total === 0 || covered / total < 0.75) return null;
    return looks(cover ?? dlg);
  }

  /** 画面のいちばん手前の窓。showModal の dialog か、後ろを幕で覆う aria-modal の窓。無ければ null。 */
  function topLayer() {
    const cands = [...document.querySelectorAll("dialog,[role=dialog],[role=alertdialog],[aria-modal=true]")].filter(shown);
    const natives = cands.filter((d) => {
      try {
        return d.matches(":modal");
      } catch {
        return false;
      }
    });
    if (natives.length) {
      let top = natives[natives.length - 1];
      for (const d of natives) {
        const r = d.getBoundingClientRect();
        const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (h && d.contains(h)) top = d;
      }
      return { el: top, kind: "native", name: label(top), ...looks(top, "::backdrop") };
    }
    for (const d of cands.reverse()) {
      if (d.getAttribute("aria-modal") !== "true") continue;
      const cov = coverOutside(d);
      if (cov) return { el: d, kind: "aria", name: label(d), ...cov };
    }
    return null;
  }

  function inPopover(el) {
    try {
      return Boolean(el.closest(":popover-open"));
    } catch {
      return false;
    }
  }

  /** その要素が、手前の窓や inert のせいで反応しないか。 */
  function blocked(el, top) {
    if (el.closest("[inert]")) return { state: "inert", by: null };
    if (top && top.kind === "native" && !top.el.contains(el) && !inPopover(el)) return { state: "inert", by: top.name };
    return null;
  }

  function describe(h) {
    let c = h;
    for (let i = 0; c && i < 6; i++, c = c.parentElement) {
      const role = c.getAttribute?.("role") || (c.tagName === "DIALOG" ? "dialog" : "");
      const name = label(c);
      if (role && name) return { role, name };
      if (c.getAttribute?.("aria-label") && name) return { role: role || c.tagName.toLowerCase(), name };
    }
    const name = label(h);
    return { role: h.getAttribute?.("role") || h.tagName.toLowerCase(), name };
  }

  function fieldValue(el) {
    // 人に見えている形で返す（パスワードは伏せ字、select は選ばれている項目の文字）
    if (el.matches?.("input[type=password]")) return "•".repeat(String(el.value ?? "").length);
    if (el.matches?.("select")) return [...el.selectedOptions].map((o) => o.textContent ?? "").join(", ");
    if (el.matches?.("input,textarea")) return String(el.value ?? "");
    if (el.isContentEditable) return String(el.innerText ?? "");
    return null;
  }

  const kind = req.kind;
  if (kind === "global") {
    const top = topLayer();
    const inert = [...document.querySelectorAll("[inert]")].filter(shown).length;
    // 出て消えた知らせ（ctx.addInitScript の liveRegionWatcher が貯めたもの）。人の目に見えていた物だけ。
    // 今も見えている物は snapshot に出るので除く。出て 1.2 秒たたず、まだ見えたか分からない物は次の回に回す
    const K = Symbol.for("worldsim.live");
    const seen = globalThis[K] ?? [];
    const faded = [];
    const now = Date.now();
    const keep = [];
    for (const s of seen.splice(0)) {
      if (!s.seen) {
        if (s.at !== undefined && now - s.at < 1200) keep.push(s);
        continue;
      }
      const el = s.ref?.deref?.();
      const still = el && el.isConnected && shown(el) && norm(el.innerText ?? el.textContent).includes(s.text);
      if (!still && !faded.includes(s.text)) faded.push(s.text);
    }
    seen.push(...keep);
    return {
      top: top ? { kind: top.kind, name: top.name, alpha: top.alpha, light: top.light, blur: top.blur } : null,
      inert,
      faded: faded.slice(-5),
      viewport: { width: VW, height: VH },
      popups: [...document.querySelectorAll(":popover-open,[aria-expanded=true][aria-controls]")]
        .map((el) => el.matches(":popover-open") ? el : document.getElementById(el.getAttribute("aria-controls")))
        .filter(shown).map((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return [x, y, width, height].map(Math.round).join(",");
        }),
    };
  }
  if (kind === "is_top") {
    const top = topLayer();
    return Boolean(top && top.el === el0);
  }
  if (kind === "inert_walk") {
    return { inert: Boolean(el0.closest("[inert]")), has: Boolean(el0.querySelector("[inert]")) };
  }
  if (kind === "value") return fieldValue(el0);
  if (kind === "field") {
    // 空の欄に薄い字で出ている案内（placeholder 属性・aria-placeholder）。snapshot に /placeholder の行が出ない欄もあるので、ここでも読む
    const ph = placeholderText(el0);
    return { value: fieldValue(el0), editable: el0.isContentEditable, secret: Boolean(el0.matches?.("input[type=password]")), placeholder: ph || null };
  }
  if (kind === "target") {
    const top = topLayer();
    const bl = blocked(el0, top);
    const disabled = Boolean(el0.disabled || el0.closest("[aria-disabled=true]") || el0.closest("fieldset[disabled]"));
    const readonly = Boolean(el0.readOnly || el0.getAttribute("aria-readonly") === "true");
    const ph = placeholderText(el0);
    return { blocked: bl, disabled, readonly, value: fieldValue(el0), name: label(el0), placeholder: ph || null };
  }
  if (kind === "hit") {
    const r = el0.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    if (r.width < 1 || r.height < 1 || x < 0 || y < 0 || x > VW || y > VH) return null;
    const h = hitRoot(el0).elementFromPoint(x, y);
    if (!h || h === el0 || el0.contains(h)) return null;
    if (h.tagName === "LABEL" && h.control === el0) return null;
    return describe(h);
  }
  if (kind === "focus") {
    let act = document.activeElement;
    while (act?.shadowRoot?.activeElement) act = act.shadowRoot.activeElement;
    if (!act || act === document.body || act === document.documentElement) return null;
    const tag = act.tagName.toLowerCase();
    const role = act.getAttribute("role") || "";
    const field = textField(act);
    const what = field ? "field" : tag === "button" || role === "button" || /^(submit|button|reset)$/.test(act.type ?? "") ? "button" : tag === "a" || role === "link" ? "link" : tag === "iframe" ? "frame" : "other";
    const ph = field ? placeholderText(act) : "";
    return { what, name: label(act), placeholder: ph || null };
  }
  return null;
}

/**
 * ctx.addInitScript に渡す。role=status / alert / aria-live の中に出た短い文を覚えておく（数秒で消える知らせを見落とさないため）。
 * 会話の本文のような長い領域は覚えない。
 */
export function liveRegionWatcher() {
  const K = Symbol.for("worldsim.live");
  if (globalThis[K]) return;
  const seen = [];
  globalThis[K] = seen;
  const SEL = "[role=status],[role=alert],[aria-live=polite],[aria-live=assertive],output";
  const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  // 人の目に見えていたか。読み上げ専用（1px に切り詰めた sr-only）・透明・祖先ごと隠れている物は見えていない
  const eye = (el) => {
    if (!el?.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) return false;
    if (typeof el.checkVisibility === "function" && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const st = getComputedStyle(el);
    return !/rect\(0(px)?,? ?0(px)?,? ?0(px)?,? ?0(px)?\)/.test(st.clip) && !/inset\(50%\)/.test(st.clipPath);
  };
  const record = (region) => {
    const t = norm(region.innerText ?? region.textContent);
    if (!t || t.length > 200) return;
    const last = seen[seen.length - 1];
    if (last && last.text === t) return;
    const s = { text: t, ref: typeof WeakRef === "function" ? new WeakRef(region) : null, seen: false, at: Date.now() };
    // 出た瞬間は現れる途中（透明から）のことがあるので、少し後にも見る
    const look = () => {
      if (!s.seen && eye(region) && norm(region.innerText ?? region.textContent).includes(t)) s.seen = true;
    };
    look();
    setTimeout(look, 300);
    setTimeout(look, 1000);
    seen.push(s);
    if (seen.length > 30) seen.shift();
  };
  const mo = new MutationObserver((muts) => {
    for (const m of muts) {
      const n = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      const live = n?.closest?.(SEL);
      if (live) {
        record(live);
        continue;
      }
      for (const a of m.addedNodes) {
        if (a.nodeType !== 1) continue;
        const inner = a.matches(SEL) ? a : a.querySelector(SEL);
        if (inner) record(inner);
      }
    }
  });
  mo.observe(document, { subtree: true, childList: true, characterData: true });
}

// ---------- snapshot の文字の組み直し（純粋な部分。ブラウザーに触らない） ----------

const REF_RE = / \[ref=(?:f\d+)?e\d+\]/g;
const LINE_REF = /\[ref=((?:f\d+)?e\d+)\]/;
const indentOf = (l) => /^\s*/.exec(l)[0].length;
const stripRefs = (l) => l.replace(REF_RE, "");

/** lines[i] の子孫の行の終わり（含まない）。 */
export function subtreeEnd(lines, i) {
  const k = indentOf(lines[i]);
  let j = i + 1;
  while (j < lines.length && (lines[j].trim() === "" || indentOf(lines[j]) > k)) j++;
  return j;
}

/** 後ろの幕の見た目を、人が見たままの言葉にする。見た目を確かめられないときは何も言わない。 */
function backdropWords(top) {
  if (top.blur) return "ぼやけていて";
  if (top.alpha >= 0.25) return top.light ? "白っぽく覆われていて" : "暗くなっていて";
  if (top.alpha >= 0.05) return top.light ? "薄く白っぽく覆われていて" : "少し暗くなっていて";
  return "";
}

const unquote = (s) => {
  const t = String(s).trim();
  if (/^".*"$/.test(t)) {
    try {
      return JSON.parse(t);
    } catch {}
  }
  if (/^'.*'$/.test(t)) return t.slice(1, -1).replace(/''/g, "'");
  return t;
};
const squashText = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/**
 * 入力欄の行（textbox / searchbox / combobox）と、その中の /placeholder・薄い字の写し（::before の content が text として出たもの）。
 * text: その欄の行と子孫の行に出ている文字（中身が snapshot に出ているかを見るため）
 * 名前に「: 」があると（薄い字「例: …」が名前になった欄など）、ariaSnapshot は行全体を単一引用符で包む。
 */
export function fieldLines(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*- '?(textbox|searchbox|combobox)\b.*\[ref=/.test(lines[i])) continue;
    const end = subtreeEnd(lines, i);
    const k = indentOf(lines[i]);
    let ph = null;
    const echo = [];
    const texts = [];
    const own = /\]'?:\s*(.+)$/.exec(lines[i]);
    if (own) texts.push(unquote(own[1]));
    for (let j = i + 1; j < end; j++) {
      const m = /^\s*- \/placeholder: (.*)$/.exec(lines[j]);
      if (m && indentOf(lines[j]) === k + 2) ph = { line: j, text: unquote(m[1]) };
      else {
        const t = /:\s+(.+)$/.exec(lines[j]);
        if (t) texts.push(unquote(t[1]));
        const n = /^\s*- [a-z]+ "((?:[^"\\]|\\.)*)"/.exec(lines[j]);
        if (n) texts.push(unquote(`"${n[1]}"`));
      }
    }
    if (ph) {
      for (let j = i + 1; j < end; j++) {
        if (indentOf(lines[j]) !== k + 2) continue;
        const m = /^\s*- (?:text|generic|paragraph): (.*)$/.exec(lines[j]);
        if (m && unquote(m[1]) === ph.text) echo.push(j);
      }
    }
    out.push({ field: i, ref: LINE_REF.exec(lines[i])[1], placeholder: ph?.line ?? null, phText: ph?.text ?? null, echo, texts, text: squashText(texts.join(" ")) });
  }
  return out;
}

/** 互換: 空の欄の薄い字の写しがある欄だけ。 */
export function placeholderEchoes(lines) {
  return fieldLines(lines).filter((f) => f.placeholder !== null && f.echo.length);
}

/**
 * 値の無い入力欄の印（Phase 3e）。人には枠だけの欄か、薄い字の案内だけが出ている欄に見えている。
 * snapshot は値の無い欄を「- textbox "件名" [ref=e1]」とだけ出すので、空なのか中身が読めないだけなのかが区別できない。
 * デスクトップ（atspi_dump.py の empty_mark）も同じ言葉にする。
 */
export function emptyMark(ph) {
  const t = squashText(ph);
  if (!t) return "（空）";
  return `（空。薄い字で「${t.length > 60 ? `${t.slice(0, 60)}…` : t}」と表示）`;
}

/** 操作の記録で入力欄を呼ぶ言葉。本当の名前が無いときは、薄い字の案内を名前と混ぜない。 */
export function fieldTargetWords(target, { list = false } = {}) {
  const kind = list ? "一覧" : "欄";
  const cut = (s) => {
    const t = squashText(s);
    return t.length > 60 ? `${t.slice(0, 60)}…` : t;
  };
  const name = cut(target?.name);
  if (name) return `「${name}」の${kind}`;
  const ph = cut(target?.placeholder);
  if (ph) return `薄い字で「${ph}」と表示されている${kind}`;
  return "";
}

/** 欄の行に空の印を付ける。kids = 消さずに残る子の行があるか（無ければ行末の「:」を外す）。 */
function markEmpty(line, ph, kids) {
  const mark = emptyMark(ph);
  const m = /^(.*?\[ref=(?:f\d+)?e\d+\](?: \[[^\]]*\])*)(.*)$/.exec(line);
  if (!m) return `${line} ${mark}`;
  const [, head, rest] = m;
  // 単一引用符で包まれた行は、閉じる引用符の後ろに印を置く
  const open = /^\s*- '/.test(line) && rest.startsWith("'") ? "'" : "";
  const done = `${head}${open}`;
  const tail = rest.slice(open.length);
  if (!tail) return `${done} ${mark}`;
  if (tail === ":") return kids ? `${done} ${mark}:` : `${done} ${mark}`;
  // 「: 文字」— 欄の値は空なのに木が文字を出している。薄い字の案内の写しなら消し、ほかは残す
  const inline = /^:\s*(.*)$/.exec(tail);
  if (inline && ph && squashText(unquote(inline[1])) === squashText(ph)) return kids ? `${done} ${mark}:` : `${done} ${mark}`;
  return `${done} ${mark}${tail}`;
}

/**
 * 組み直した snapshot の文字を返す。
 *  layers.top: 手前の窓 {name, alpha, light, blur, line}（line = その窓の行。見つからなければ null）
 *  layers.inertLines: inert の部分の根の行の番号
 *  layers.fields: 入力欄（fieldLines の要素に、ページで読んだ value・secret・phAttr を足したもの）。値が空なら欄の行に emptyMark の印
 *  layers.emptyFields: 空の入力欄（placeholderEchoes の要素で、実際に空だったもの。互換）
 *  layers.faded: 出て消えた知らせの文
 */
export function composeScreen(raw, layers = {}) {
  const lines = String(raw).split("\n");
  const drop = new Set();
  const emptyLine = new Map(); // 欄の行の番号 → 空の印（その欄の placeholder の文字。無ければ null）
  const addAfter = new Map(); // 行の番号 → その行の子として足す行
  const secretLine = new Map(); // 行の番号 → 伏せ字
  const fields = [...(layers.fields ?? []), ...(layers.emptyFields ?? []).map((f) => ({ ...f, value: "" }))];
  for (const f of fields) {
    if (f.value === null || f.value === undefined) continue;
    const v = squashText(f.value);
    if (!v) {
      // 空の欄: 欄の行に「空」と書く。薄い字の案内は中身ではないので、印の中に「薄い字で…」として書き、
      // 木に出ている案内の行（/placeholder と ::before の写し）は消す
      for (const j of f.echo ?? []) drop.add(j);
      if (f.placeholder !== null && f.placeholder !== undefined) drop.add(f.placeholder);
      emptyLine.set(f.field, squashText(f.phText ?? f.phAttr ?? "") || null);
      continue;
    }
    // 中身のある欄: 薄い字の案内はもう見えない。中身が snapshot に出ていなければ足す
    if (f.placeholder !== null && f.placeholder !== undefined) drop.add(f.placeholder);
    if (f.secret) {
      // パスワードの欄: snapshot は入れた文字をそのまま出すが、人には伏せ字に見える
      secretLine.set(f.field, v);
      continue;
    }
    for (const j of f.echo ?? []) if (squashText(f.phText) !== v) drop.add(j);
    const shownText = squashText(String(f.text ?? "").replace(f.phText ?? "\u0000", ""));
    // 編集できる欄の札は子のボタン等にも出る。表示済みの分だけ順に引き、
    // 同名の札や、札に続けて入力した文字は残す。
    let missing = String(f.value);
    if (f.editable && f.texts.length) {
      let pos = 0;
      missing = "";
      for (const part of f.texts) {
        if (!part || part === f.phText) continue;
        const at = f.value.indexOf(part, pos);
        if (at < 0) continue;
        missing += f.value.slice(pos, at);
        pos = at + part.length;
      }
      missing += f.value.slice(pos);
    }
    if (f.editable ? squashText(missing) : !shownText.includes(v.slice(0, 40))) {
      const pad = " ".repeat(indentOf(lines[f.field]) + 2);
      const body = missing.length > 300 ? `${missing.slice(0, 300)}…` : missing;
      addAfter.set(f.field, body.split("\n").map((t) => `${pad}- text: ${JSON.stringify(t)}`));
    }
  }
  const inertRoots = new Set(layers.inertLines ?? []);
  const inertAll = new Set();
  for (const i of inertRoots) for (let j = i; j < subtreeEnd(lines, i); j++) inertAll.add(j);

  // 1 行を直す。消す行は []、子を足す行は複数の行を返す
  const fix = (l, j) => {
    if (drop.has(j)) return [];
    let s = l;
    if (emptyLine.has(j)) {
      let kids = false;
      for (let x = j + 1; x < subtreeEnd(lines, j); x++) if (lines[x].trim() && !drop.has(x)) kids = true;
      s = markEmpty(s, emptyLine.get(j), kids);
    }
    if (secretLine.has(j)) s = s.replace(/\]('?):\s.*$/, (_, q) => `]${q}: ${secretLine.get(j)}`);
    if (inertAll.has(j)) {
      s = stripRefs(s);
      if (inertRoots.has(j)) s = s.replace(/(:?)$/, " [反応しない]$1");
    }
    const extra = addAfter.get(j);
    if (!extra) return [s];
    if (!/:$/.test(s) && !/\]:\s/.test(s)) s = `${s}:`;
    return [s, ...extra];
  };
  const fixAll = (from, to, skip) => {
    const out = [];
    for (let j = from; j < to; j++) {
      if (skip && skip(j)) continue;
      out.push(...fix(lines[j], j));
    }
    return out;
  };

  const head = [];
  for (const t of layers.faded ?? []) head.push(`［少し前に画面に出て、今は消えている知らせ:「${t}」］`);

  const top = layers.top;
  if (!top) return [...head, ...fixAll(0, lines.length)].join("\n");
  const name = top.name ? `「${top.name}」の` : "";
  const backdrop = backdropWords(top);
  head.push(`［画面の手前に${name}窓が開いています。後ろの画面は${backdrop ? `${backdrop}、` : ""}押したり入力したりできません］`);
  if (top.line === null || top.line === undefined) {
    // 窓の行が見つからない（名前の無い窓など）。並びはそのままにして、知らせだけ足す
    return [...head, ...fixAll(0, lines.length)].join("\n");
  }
  const end = subtreeEnd(lines, top.line);
  const k = indentOf(lines[top.line]);
  const front = fixAll(top.line, end).map((s) => s.slice(Math.min(k, indentOf(s))));
  const back = fixAll(0, lines.length, (j) => j >= top.line && j < end)
    .filter((s) => s.trim())
    .map(stripRefs);
  const out = [...head, ...front];
  if (back.length) out.push("［ここから後ろの画面（手前の窓の後ろに見えている部分）］", ...back);
  return out.join("\n");
}

const OPTION_LIMIT = 40;

/** 閉じた選択の一覧（番号の無い option の並び）が長いときは、先頭と選ばれている項目だけ残す。 */
export function foldOptions(lines) {
  const out = [];
  let count = 0;
  let folded = 0;
  let pad = "";
  const flush = () => {
    if (folded) out.push(`${pad}- text: …（ほか ${folded} 件の項目。項目の文字を指定すれば select で選べる）`);
    count = 0;
    folded = 0;
  };
  for (const l of lines) {
    const m = /^(\s*)- option\b/.exec(l);
    if (!m || LINE_REF.test(l)) {
      flush();
      out.push(l);
      continue;
    }
    if (count && m[1] !== pad) flush();
    pad = m[1];
    if (++count <= OPTION_LIMIT || l.includes("[selected]")) out.push(l);
    else folded++;
  }
  flush();
  return out;
}

const SNAPSHOT_CHARS = 9000;
const SNAPSHOT_LINES = 450;
/** 末尾に残す分（送信などのボタンは、長い画面の下にあることが多い）。 */
const TAIL_CHARS = 2000;
/** 名前も文字も無い入れ物の行と、中身の無い知らせの置き場。長い画面では先に省く（押せる見た目の行は残す）。 */
const BARE_LINE = /^\s*- (?:generic|log)(?: \[(?!cursor)[^\]]*\])*:?\s*$/;

/** 先頭から数えて、文字数と行数に収まる行の数。 */
function fitting(lines, chars, count) {
  let used = 0;
  let n = 0;
  while (n < lines.length && n < count && used + lines[n].length <= chars) used += lines[n++].length + 1;
  return n;
}

/** 座標は優先順位にだけ使い、操作対象の照合や記録には渡さない。 */
export function splitBoxes(snapshot) {
  const boxes = new Map();
  // 名前に「: 」を含む行は全体が '…' で囲まれるので、box の後ろに ' が付く
  const text = snapshot.replace(/^([^\n]*?) \[box=(-?\d+,-?\d+,\d+,\d+)\](?='?(?::|$))/gm, (_, line, box) => {
    const ref = LINE_REF.exec(line)?.[1];
    if (ref) boxes.set(ref, box.split(",").map(Number));
    return line;
  });
  return { text, boxes };
}

/** 行の役割。名前に「: 」を含む行は全体が '…' で囲まれる。 */
const roleOf = (l) => /^\s*- '?([a-z]+)/.exec(l)?.[1];
const FRONT_ROLES = new Set(["dialog", "alertdialog", "menu", "listbox", "tooltip"]);
const FIELD_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);
/** 似た行を間引くとき、見出し・タブ・選ばれている項目・入力の途中の欄は、この件数ぶん後まで残す。 */
const KEPT_LONGER = 30;
/** 本文を抱えた長い行は、この字数ごとに似た行 1 件ぶん後に回す。1 行で短い行の並びを押し出さないため。 */
const LONG_LINE = 200;

/**
 * 行ごとの残す順。rank は場所（手前の窓か、画面の中か外か）、level は同じ親の下に並ぶ同じ役割の行の何番目か
 * （両端から数え、長い行は後に回す）。同じ rank なら level の小さい行から残すので、似た行の多い所から先に間引かれる。
 */
function priorities(lines, { boxes, viewport, popups = [] }) {
  const stack = [];
  const counts = new Map();
  const rows = lines.map((line, i) => {
    const indent = indentOf(line);
    while (stack.length && stack.at(-1).indent >= indent) stack.pop();
    const parent = stack.at(-1);
    const box = boxes?.get(LINE_REF.exec(line)?.[1]);
    const [x, y, w, h] = box ?? [];
    const visible = box && viewport
      ? w > 0 && h > 0 && x < viewport.width && y < viewport.height && x + w > 0 && y + h > 0
      : parent?.visible;
    const role = roleOf(line);
    const front = parent?.front || FRONT_ROLES.has(role)
      || ((role === "option" || role === "menuitem") && LINE_REF.test(line))
      || (box && popups.includes(box.join(",")));
    const rank = line.startsWith("［") || / \[active\]/.test(line) ? 0 : front ? (visible ? 0 : 1) : visible ? 2 : 3;
    const group = `${parent?.i} ${role} ${!!visible}`;
    const nth = counts.get(group) ?? 0;
    counts.set(group, nth + 1);
    const row = { i, indent, visible, front, parent, rank, group, nth, role, line };
    stack.push(row);
    return row;
  });
  // 親は子より先に並ぶ。間引かれる親の下の行は、親より先には残さない
  for (const r of rows) {
    const nth = Math.min(2 * r.nth, 2 * (counts.get(r.group) - 1 - r.nth) + 1) + Math.floor(r.line.length / LONG_LINE);
    r.base = Math.max(nth, r.parent?.base ?? 0);
    const keptLonger = r.role === "heading" || r.role === "tab" || / \[(?:selected|checked|pressed)\]/.test(r.line)
      || (FIELD_ROLES.has(r.role) && /\]'?: \S/.test(r.line));
    r.level = keptLonger ? r.base - KEPT_LONGER : r.base;
  }
  return rows.map(({ rank, level }) => ({ rank, level }));
}

/** 元の順で読み返せるよう、残す行だけを優先順に選ぶ。省略区間を分けるたびに案内の分も確保する。 */
function selectLines(lines, order, omitted) {
  const keep = new Set();
  const hintSize = 96;
  let chars = hintSize, count = 1;
  const take = (i) => {
    if (keep.has(i)) return;
    const gaps = 1 - Number(i === 0 || keep.has(i - 1)) - Number(i === lines.length - 1 || keep.has(i + 1));
    const cost = lines[i].length + 1 + gaps * hintSize;
    if (chars + cost > SNAPSHOT_CHARS || count + 1 + gaps > SNAPSHOT_LINES) return;
    keep.add(i);
    chars += cost;
    count += 1 + gaps;
  };
  const shown = [...order.keys()]
    .filter((i) => order[i].rank < 3)
    .sort((a, b) => order[a].rank - order[b].rank || order[a].level - order[b].level || a - b);
  shown.forEach(take);
  // 選んでいる途中は省略区間が細切れになり、案内の分を多く見積もる。区間がつながった後で入る行を拾う
  shown.forEach(take);
  const tail = fitting([...lines].reverse(), TAIL_CHARS, 80);
  for (let i = lines.length - 1; i >= lines.length - tail; i--) if (order[i].rank === 3) take(i);
  for (let i = 0; i < lines.length - tail; i++) if (order[i].rank === 3) take(i);

  const out = [];
  for (let i = 0; i < lines.length;) {
    if (keep.has(i)) {
      out.push(lines[i++]);
      continue;
    }
    const start = i;
    while (i < lines.length && !keep.has(i)) i++;
    omitted?.push({ unit: "line", start, end: i });
    const heading = lines.slice(start, i).find((l) => /^\s*- heading\b/.test(l));
    const name = stripRefs(heading ?? lines[start]).trim().slice(0, 28);
    const where = start === 0 ? "上部" : i === lines.length ? "下部" : "中ほど";
    out.push(`  …(${where}は省略) ${name} など${i - start}行。PageUp / PageDown でスクロール`);
  }
  return out.join("\n");
}

/** Actor に渡す長さに切る。 */
export function trimSnapshot(raw, view = {}) {
  let lines = foldOptions(String(raw).split("\n").filter((l) => !/^\s*- \/url:/.test(l)));
  const plain = (l) => l.replace(/ \[cursor=pointer\]/g, "");
  if (fitting(lines.map(plain), SNAPSHOT_CHARS, SNAPSHOT_LINES) === lines.length) return lines.map(plain).join("\n");
  const order = priorities(lines, view).filter((_, i) => !BARE_LINE.test(lines[i]));
  lines = lines.filter((l) => !BARE_LINE.test(l)).map(plain);
  if (fitting(lines, SNAPSHOT_CHARS, SNAPSHOT_LINES) === lines.length) return lines.join("\n");
  return selectLines(lines, order, view.omitted);
}

// ---------- ブラウザーに触る部分 ----------

const ROLE_JA = { dialog: "窓", alertdialog: "窓", button: "ボタン", link: "リンク", textbox: "欄", img: "画像", status: "知らせ", alert: "知らせ", tooltip: "吹き出し", menu: "メニュー", listbox: "一覧" };

const refLoc = (page, ref) => page.locator(`aria-ref=${ref}`);

/** inert の部分の根の行を探す（[inert] がある時だけ。木を上から下り、inert を含む枝にだけ入る）。 */
async function findInertLines(page, lines) {
  const out = [];
  let budget = 120;
  const walk = async (from, to, k) => {
    for (let i = from; i < to; i++) {
      if (indentOf(lines[i]) !== k || !lines[i].trim()) continue;
      const end = subtreeEnd(lines, i);
      const m = LINE_REF.exec(lines[i]);
      if (!m) {
        if (end > i + 1) await walk(i + 1, end, k + 2);
        continue;
      }
      if (budget-- <= 0) return;
      const r = await refLoc(page, m[1]).evaluate(screenProbe, { kind: "inert_walk" }, { timeout: 1500 }).catch(() => null);
      if (!r) continue;
      if (r.inert) out.push(i);
      else if (r.has && end > i + 1) await walk(i + 1, end, k + 2);
    }
  };
  const k0 = lines.length ? Math.min(...lines.filter((l) => l.trim()).map(indentOf)) : 0;
  await walk(0, lines.length, k0);
  return out;
}

/** 生の snapshot を、人の見え方に合わせて組み直す。ページに触れない・失敗したら生のまま返す。 */
export async function readScreen(page, raw) {
  const g = await page.evaluate(screenProbe, { kind: "global" }).catch(() => null);
  if (!g) return { text: String(raw), layers: null };
  const lines = String(raw).split("\n");
  const layers = { top: null, inertLines: [], emptyFields: [], faded: g.faded ?? [] };
  if (g.top) {
    layers.top = { ...g.top, line: null };
    for (let i = 0; i < lines.length; i++) {
      if (!/^\s*- (dialog|alertdialog)\b/.test(lines[i])) continue;
      const m = LINE_REF.exec(lines[i]);
      if (!m) continue;
      const isTop = await refLoc(page, m[1]).evaluate(screenProbe, { kind: "is_top" }, { timeout: 1500 }).catch(() => false);
      if (isTop) {
        layers.top.line = i;
        break;
      }
    }
  } else if (g.inert > 0) {
    layers.inertLines = await findInertLines(page, lines);
  }
  // 入力欄の中身を読み、snapshot の出し方（薄い字の案内を中身として出す・contenteditable の中身を出さない）を、見たままに直す
  layers.fields = [];
  for (const f of fieldLines(lines).slice(0, 20)) {
    const v = await refLoc(page, f.ref).evaluate(screenProbe, { kind: "field" }, { timeout: 1500 }).catch(() => undefined);
    if (!v || v.value === undefined || v.value === null) continue;
    layers.fields.push({ ...f, value: v.value, editable: v.editable, secret: v.secret, phAttr: v.placeholder ?? null });
  }
  return { text: composeScreen(raw, layers), layers, viewport: g.viewport, popups: g.popups };
}

const coded = (code, message, detail) => Object.assign(new Error(message), { code, detail });

function blockedMessage(verb, bl) {
  if (bl.by) return `${verb}（画面の手前に「${bl.by}」の窓が開いていて、後ろの画面は反応しません）`;
  if (bl.by === "") return `${verb}（画面の手前に窓が開いていて、後ろの画面は反応しません）`;
  return `${verb}（その部分は押しても入力しても反応しません）`;
}

function coverWords(c) {
  if (!c) return "別の部品";
  const what = ROLE_JA[c.role] ?? "部品";
  return c.name ? `「${c.name}」の${what}` : `別の${what}`;
}

/**
 * 押す・入れる前に、相手が反応する状態かを確かめる。反応しなければ理由の付いた失敗を投げる。
 * 確かめられない（evaluate が失敗する）ときは何もしない（Playwright の判定に任せる）。
 */
export async function preflight(loc, op) {
  const verb = { fill: "入力できませんでした", select: "選べませんでした" }[op] ?? "押せませんでした";
  const t = await loc.evaluate(screenProbe, { kind: "target" }, { timeout: 3000 }).catch(() => null);
  if (!t) return null;
  if (t.blocked) throw coded("INERT", blockedMessage(verb, t.blocked));
  if (t.disabled) throw coded("DISABLED", `${verb}（その部品は今は使えない状態です）`);
  if (op === "fill" && t.readonly) throw coded("READONLY", `${verb}（その欄は書き換えられない状態です）`);
  await loc.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
  const cover = await loc.evaluate(screenProbe, { kind: "hit" }, { timeout: 2000 }).catch(() => null);
  if (cover) {
    // 自前の当たり判定は外れることがあるので、Playwright の「押せるか」（押さない試し）でも確かめる
    let intercepted = false;
    let detail = "";
    try {
      await loc.click({ trial: true, timeout: 1500 });
    } catch (e) {
      detail = String(e.message ?? e).slice(0, 1500);
      intercepted = /intercepts pointer events/.test(detail);
    }
    if (intercepted) throw coded("CLICK_INTERCEPTED", `${verb}（手前に${coverWords(cover)}が重なっています）`, detail);
  }
  return t;
}

const squash = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** 欄の種類（"select"・input の type・それ以外は null）。 */
export async function fieldType(loc) {
  return await loc.evaluate((el) => (el.tagName === "SELECT" ? "select" : el.tagName === "INPUT" ? el.type : null), undefined, { timeout: 3000 }).catch(() => null);
}

const pad2 = (n) => String(n).padStart(2, "0");
const DATE = "(\\d{4})\\s*[-/.年]\\s*(\\d{1,2})\\s*[-/.月]\\s*(\\d{1,2})\\s*日?";
const TIME = "(\\d{1,2})\\s*[:時]\\s*(\\d{1,2})\\s*分?";
const TEMPORAL = {
  date: [new RegExp(`^${DATE}$`), (m) => `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`, "日付の欄です。2027-01-05 の形で入れてください"],
  time: [new RegExp(`^${TIME}$`), (m) => `${pad2(m[1])}:${pad2(m[2])}`, "時刻の欄です。09:30 の形で入れてください"],
  month: [/^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*月?$/, (m) => `${m[1]}-${pad2(m[2])}`, "年と月の欄です。2027-01 の形で入れてください"],
  "datetime-local": [new RegExp(`^${DATE}[T\\s]+${TIME}$`), (m) => `${m[1]}-${pad2(m[2])}-${pad2(m[3])}T${pad2(m[4])}:${pad2(m[5])}`, "日時の欄です。2027-01-05T09:30 の形で入れてください"],
};

/** 日付・時刻・数の欄は、人が打つ書き方（2027/1/5・全角の数字・桁区切り）を欄の受け取る形にする。直せなければ理由を付けて失敗。 */
export function normalizeInput(type, text) {
  const s = String(text ?? "");
  if (type === "number") return s.normalize("NFKC").replace(/,/g, "").trim();
  const t = TEMPORAL[type];
  if (!t || !s.trim()) return s;
  const m = t[0].exec(s.normalize("NFKC").trim());
  if (!m) throw coded("VALUE_NOT_SET", `入力できませんでした（${t[2]}）`);
  return t[1](m);
}

/** 選びたい項目の文字から、一覧の何番目かを決める。文字の一致、値の一致、1 件だけの部分一致の順。 */
export function pickOptions(items, wanted, multiple) {
  const names = items.map((o) => squash(o.label || o.text));
  const list = () => names.filter((n, i) => n && !items[i].disabled).slice(0, 30).join("、");
  if (wanted.length > 1 && !multiple) throw coded("NO_SUCH_OPTION", "選べませんでした（この一覧で選べるのは 1 つだけです）");
  return wanted.map((w) => {
    const q = squash(w);
    let i = names.indexOf(q);
    if (i < 0) i = items.findIndex((o) => o.value !== "" && o.value === w);
    if (i < 0 && q) {
      const hits = names.flatMap((n, j) => (n.includes(q) ? [j] : []));
      if (hits.length === 1) i = hits[0];
    }
    if (i < 0) throw coded("NO_SUCH_OPTION", `選べませんでした（「${quote(q)}」という項目は一覧にありません。選べる項目: ${list()}）`);
    if (items[i].disabled) throw coded("NO_SUCH_OPTION", `選べませんでした（「${quote(names[i])}」は今は選べない項目です）`);
    return i;
  });
}

/** 選択の一覧（select 要素）から選ぶ。選んだ項目の文字を返す。 */
export async function selectOptions(loc, wanted) {
  const list = await loc.evaluate(
    (el) =>
      el.tagName === "SELECT"
        ? { multiple: el.multiple, items: [...el.options].map((o) => ({ text: o.textContent ?? "", label: o.label, value: o.value, disabled: o.disabled || Boolean(o.closest("optgroup[disabled]")) })) }
        : null,
    undefined,
    { timeout: 3000 },
  );
  if (!list) throw coded("NOT_A_LIST", "選べませんでした（ここは選択の一覧ではありません。押して開く形の一覧は、click で開いてから項目を押します）");
  const indexes = pickOptions(list.items, [wanted].flat(), list.multiple);
  await loc.selectOption(indexes.map((index) => ({ index })), { timeout: 5000 });
  return indexes.map((i) => squash(list.items[i].label || list.items[i].text));
}
const quote = (s, n = 60) => {
  const t = squash(s);
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
// 見た目の書式だけの違いは比べない。書いた文字の行頭の「- 」「1. 」「# 」「> 」を箇条書き・見出しに変えたり、
// **太字** の記号を消したりする欄（Markdown のエディター）では、人の目には同じ中身が並んでいる。空白も比べない。
const sameText = (a, b) => {
  const plain = (s) =>
    String(s ?? "")
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*(?:[-*+•・]|\d+[.)]|#{1,6}|>)\s+/, ""))
      .join("")
      .replace(/(\*\*|__|~~|`)/g, "")
      .replace(/\s+/g, "");
  return plain(a) === plain(b);
};

// 編集欄の中で独立した部品だけを数える。段落・改行・文字の装飾は普通の文章として扱う。
function editorState(el, prepare) {
  if (!el.isContentEditable) return null;
  const parts = [...el.querySelectorAll('[contenteditable="false" i],img,svg,video,audio,canvas,object,iframe,button,[role="img"],[role="button"]')]
    .map((p) => [p.localName, p.getAttribute("alt"), p.getAttribute("aria-label"), p.textContent]);
  if (prepare && parts.length) {
    el.focus();
    if (!el.matches(":focus")) throw new Error("編集欄に入力位置を移せませんでした。");
    // 選択範囲を残すと、その部分が入力で消える。末尾の札の外側にカーソルを置く。
    const selection = el.ownerDocument.getSelection();
    selection.collapse(el, el.childNodes.length);
  }
  return { parts, value: el.innerText };
}

/** 部品があるときだけ、欄全体を選ぶ fill を避け、ブラウザーの文字入力を使う。 */
export async function fillField(loc, text, before, settle) {
  const editor = await loc.evaluate(editorState, true, { timeout: 3000 });
  if (!editor?.parts.length) {
    await loc.fill(text, { timeout: 5000 });
    return await verifyFill(loc, text, before, settle);
  }
  if (!text) throw coded("VALUE_NOT_SET", "部品があるため欄を空にしませんでした。");
  await loc.page().keyboard.insertText(text);
  await settle?.();
  const after = await loc.evaluate(editorState, false, { timeout: 2000 }).catch(() => null);
  if (!after) return "書き足した後、欄の文字と部品が残っているか確認できませんでした。";
  if (JSON.stringify(after.parts) !== JSON.stringify(editor.parts)) {
    return "書き足した後、元の部品が消えたか、変わっています。";
  }
  if (after.value === editor.value) throw coded("VALUE_NOT_SET", "書き足せませんでした（欄の中身は前のままです）。");
  if (!sameText(after.value, editor.value + text)) return `書き足した後の中身が指定と違います。欄には「${quote(after.value)}」と入っています。`;
  return "元の部品を残し、末尾に書き足しました。";
}

/** fill の後に欄の中身を読み直す。入っていなければ失敗を投げ、違えば一言を返す。 */
export async function verifyFill(loc, text, before, settle) {
  const want = squash(text);
  const read = () => loc.evaluate(screenProbe, { kind: "value" }, { timeout: 2000 }).catch(() => undefined);
  const now = await read();
  if (now === undefined || now === null) {
    await settle?.();
    return null; // 読めない（作り直された・欄ではない）。確かめられないので何も言わない
  }
  let got = squash(now);
  if (/^•+$/.test(got) && got.length === String(text ?? "").length) got = want; // パスワードの欄（伏せ字で読める）
  if (want && !got) throw coded("VALUE_NOT_SET", "入力できませんでした（欄は空のままです）");
  const same = got === want || sameText(now, text);
  if (want && before !== undefined && before !== null && squash(before) === got && !same) {
    throw coded("VALUE_NOT_SET", `入力できませんでした（欄の中身は前のまま「${quote(got)}」です）`);
  }
  await settle?.();
  const later = await read();
  if (!same) return `欄には「${quote(got)}」と入っています（入れた文字と違います）。`;
  if (later !== undefined && later !== null && want && !squash(later)) return "入れた直後は入っていましたが、今は欄が空です。";
  return null;
}

/** キーを押す前に、どこが選ばれているか（人には文字の点滅や枠で見えている）。 */
export async function focusWords(page) {
  const f = await page.evaluate(screenProbe, { kind: "focus" }).catch(() => undefined);
  if (f === undefined) return "";
  if (f === null) return "どの欄もボタンも選ばれていない状態で";
  const what = { field: "欄", button: "ボタン", link: "リンク", frame: "枠", other: "部分" }[f.what] ?? "部分";
  if (f.what === "field") {
    const words = fieldTargetWords(f);
    return words ? `${words}で` : "名前の無い欄で";
  }
  return f.name ? `「${quote(f.name, 40)}」の${what}で` : `名前の無い${what}で`;
}
