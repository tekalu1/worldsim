#!/usr/bin/env python3
# AT-SPI の木を、Actor が読める大きさに絞って JSON で出す。ref はこの出力にだけ有効な番号。
#   python3 atspi_dump.py [query] [max_nodes] [cells]
#   query が「A1:D8」「B2」のようなセル範囲なら、表計算のそのセルだけを出す。
#   それ以外の query は、役割・名前・文字に含まれる行だけに絞る。
# 絞り方:
#   - メニューバーは、上の段のメニュー名だけ出す（中の項目は出さない。query で絞ると出す）。
#   - 表計算のシートは丸ごと子に降りない（行数が約 100 万・列が約 1.6 万で終わらない）。
#     Table インターフェースで、使われている範囲（A1 から最大 12 列 x 60 行）の中身のあるセルだけ出す。
#   - 名前も文字も無い入れ物（panel など）は出さず、字下げも増やさない。
import json
import re
import sys

REF_FILE = "/tmp/worldsim-gui-refs.json"
SCREEN_W, SCREEN_H = 1280, 800
DEFAULT_COLS = 12
DEFAULT_ROWS = 60
CHROME_BUDGET = 90  # メニュー・ツールバー・ボタンなど、シート以外に出す行の上限

EDIT_ROLES = {"text", "entry", "password text"}  # 文字を入れる欄
CONTAINER_ROLES = {"panel", "filler", "viewport", "scroll pane", "root pane", "layered pane", "split pane", "glass pane", "option pane", "separator", "scroll bar", "status bar"}
ACTION_ROLES = {"push button", "toggle button", "check box", "radio button", "combo box", "text", "entry", "password text", "spin button", "page tab", "list item", "tree item", "table cell", "menu", "menu item", "check menu item", "radio menu item", "link", "slider", "label", "heading", "paragraph"}


def col_letters(n):  # 0 始まり
    s = ""
    n += 1
    while n:
        n, r = divmod(n - 1, 26)
        s = chr(65 + r) + s
    return s


def col_index(letters):
    n = 0
    for ch in letters.upper():
        n = n * 26 + (ord(ch) - 64)
    return n - 1


def parse_range(q):
    m = re.fullmatch(r"\s*([A-Za-z]{1,3})(\d{1,7})(?::([A-Za-z]{1,3})(\d{1,7}))?\s*", q or "")
    if not m:
        return None
    c1, r1 = col_index(m.group(1)), int(m.group(2)) - 1
    c2, r2 = (col_index(m.group(3)), int(m.group(4)) - 1) if m.group(3) else (c1, r1)
    if c2 < c1:
        c1, c2 = c2, c1
    if r2 < r1:
        r1, r2 = r2, r1
    # 大きすぎる範囲は切る
    c2 = min(c2, c1 + 25)
    r2 = min(r2, r1 + 199)
    return c1, r1, c2, r2


def extents(acc):
    try:
        component = acc.queryComponent()
        box = component.getExtents(0)  # 0 = 画面の座標
        try:
            return int(box.x), int(box.y), int(box.width), int(box.height)
        except AttributeError:
            vals = [int(v) for v in box]
            return vals[0], vals[1], vals[2], vals[3]
    except Exception:
        return None


def text_of(acc, limit=160):
    try:
        t = acc.queryText()
        n = t.characterCount
        if n <= 0:
            return ""
        return (t.getText(0, min(n, limit)) or "").strip()
    except Exception:
        return ""


def empty_mark(placeholder=""):
    """値の無い入力欄の印（Phase 3e。ブラウザーの workstation/screen.mjs の emptyMark と同じ言葉）。
    木は値の無い欄を「- text "件名"」とだけ出すので、空なのか中身が読めないだけなのかが区別できない。"""
    t = " ".join((placeholder or "").split())
    if not t:
        return "（空）"
    if len(t) > 60:
        t = t[:60] + "…"
    return f"（空。薄い字で「{t}」と表示）"


def edit_mark(role, editable, text, placeholder=""):
    """入力欄の行に足す文字。値の無い、入力できる欄だけに「 （空）」を返す。ほかは ""（値は出さない。パスワードも同じ）。"""
    if role not in EDIT_ROLES or not editable:
        return ""
    if (text or "").strip():
        return ""
    return " " + empty_mark(placeholder)


def placeholder_of(acc):
    # GTK は欄の薄い字を、属性「placeholder-text:…」で出す（出さないツールキットもある。そのときは「（空）」だけ）
    try:
        for a in acc.getAttributes() or []:
            if a.startswith("placeholder-text:"):
                return a[len("placeholder-text:"):]
    except Exception:
        pass
    return ""


def main():
    query_raw = (sys.argv[1] if len(sys.argv) > 1 else "").strip()
    max_nodes = int(sys.argv[2]) if len(sys.argv) > 2 else 260
    rng = parse_range(query_raw)
    query = "" if rng else query_raw.lower()
    try:
        import pyatspi
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"pyatspi を読めない: {e}"}, ensure_ascii=False))
        return 2
    try:
        desktop = pyatspi.Registry.getDesktop(0)
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"AT-SPI のデスクトップに繋がらない: {e}"}, ensure_ascii=False))
        return 2

    lines = []
    refs = {}
    state = {"seq": 0, "chrome": 0, "truncated": False, "sheet": None}

    def role_of(acc):
        try:
            return (acc.getRoleName() or "unknown").lower().replace("_", " ")
        except Exception:
            return "unknown"

    def name_of(acc):
        try:
            return (acc.name or "").strip()
        except Exception:
            return ""

    def emit(depth, role, label, acc, extra="", cell_ref=None):
        state["seq"] += 1
        ref = f"a{state['seq']}"
        box = extents(acc)
        clickable = False
        # 手前のモーダルの窓の後ろにある窓の部品は、押せないので番号を付けない（refs にも入れない）
        if box and not state.get("blocked"):
            x, y, w, h = box
            cx, cy = int(x + w / 2), int(y + h / 2)
            if w > 0 and h > 0 and 0 <= cx < SCREEN_W and 0 <= cy < SCREEN_H:
                refs[ref] = {"role": role, "name": (f"セル {cell_ref}" if cell_ref else label[:160]), "x": cx, "y": cy}
                clickable = True
        tag = f"[ref={ref}]" if clickable else ("" if state.get("blocked") else "[ref=-]")
        tail = f" {tag}" if tag else ""
        if cell_ref:
            lines.append("  " * min(depth, 8) + f'- cell {cell_ref}{(" " + label) if label else ""}{extra}{tail}')
        else:
            lbl = f' "{label}"' if label else ""
            lines.append("  " * min(depth, 8) + f"- {role}{lbl}{extra}{tail}")

    def dump_sheet(table_acc, depth):
        try:
            t = table_acc.queryTable()
        except Exception:
            return
        sheet_name = name_of(table_acc)
        if rng:
            c1, r1, c2, r2 = rng
        else:
            c1, r1, c2, r2 = 0, 0, DEFAULT_COLS - 1, DEFAULT_ROWS - 1
        try:
            nrows, ncols = t.nRows, t.nColumns
        except Exception:
            nrows, ncols = 1048576, 16384
        r2 = min(r2, nrows - 1)
        c2 = min(c2, ncols - 1)
        lines.append("  " * min(depth, 8) + f'- sheet "{sheet_name}" （{col_letters(c1)}{r1 + 1}:{col_letters(c2)}{r2 + 1} の中身のあるセル）')
        shown = 0
        empty_run = 0
        last_row = r1 - 1
        for r in range(r1, r2 + 1):
            row_has = False
            for c in range(c1, c2 + 1):
                if state["seq"] >= max_nodes + 200:
                    state["truncated"] = True
                    break
                try:
                    cell = t.getAccessibleAt(r, c)
                except Exception:
                    continue
                if cell is None:
                    continue
                txt = text_of(cell, 120)
                formula = ""
                try:
                    for a in cell.getAttributes():
                        if a.startswith("Formula:") and len(a) > 8:
                            formula = a[8:]
                except Exception:
                    pass
                if not txt and not formula:
                    continue
                row_has = True
                shown += 1
                addr = f"{col_letters(c)}{r + 1}"
                if formula.endswith("\\"):  # AT-SPI は属性の値を「:」で切るので、範囲を含む式は先頭しか来ない
                    formula = formula[:-1] + "…"
                extra = f"  (式 {formula})" if formula else ""
                emit(depth + 1, "table cell", f'"{txt}"', cell, extra, cell_ref=addr)
            if row_has:
                empty_run = 0
                last_row = r
            else:
                empty_run += 1
                # 範囲の指定が無いときは、空の行が 6 つ続いたらそこで打ち切る
                if not rng and empty_run >= 6 and r > r1:
                    break
        if shown == 0:
            lines.append("  " * min(depth + 1, 8) + "(中身のあるセルは無い)")
        state["sheet"] = {"name": sheet_name, "shown": shown, "last_row": last_row + 1}

    def match(role, label):
        if not query:
            return True
        return query in f"{role}\n{label}".lower()

    def walk(acc, depth, in_chrome_ctx=None, window=""):
        if state["seq"] >= max_nodes + 200:
            state["truncated"] = True
            return
        role = role_of(acc)
        name = name_of(acc)
        text = text_of(acc) if role not in ("menu bar", "tool bar", "table") else ""
        label = name or text

        if role in ("invalid", "unknown"):
            return

        # 表計算のシート（巨大な表）
        if role == "table":
            try:
                big = acc.queryTable().nRows > 2000
            except Exception:
                big = False
            if big:
                dump_sheet(acc, depth)
                return

        # query がセル範囲のときは、シート以外は出さない（木の中のシートだけ探す）
        if rng:
            try:
                n = acc.childCount
            except Exception:
                n = 0
            if role in ("menu bar", "tool bar", "status bar", "menu", "popup menu"):
                return
            for i in range(min(n, 40)):
                try:
                    ch = acc.getChildAtIndex(i)
                except Exception:
                    continue
                if ch is not None:
                    walk(ch, depth, window=window)
            return

        if role == "menu bar":
            names = []
            try:
                for i in range(min(acc.childCount, 20)):
                    names.append(name_of(acc.getChildAtIndex(i)))
            except Exception:
                pass
            if not query:
                if not state.get("menubar"):  # LibreOffice は同じメニューバーを 2 か所に出す
                    state["menubar"] = True
                    lines.append("  " * min(depth, 8) + f"- menu bar: {' / '.join(n for n in names if n)}")
                    state["chrome"] += 1
                return
            # query があるときは、一致するメニュー項目だけ出す（同じメニューバーが 2 か所にあるので 1 回だけ）
            if not state.get("menubar_q"):
                state["menubar_q"] = True
                walk_menu(acc, depth)
            return

        if role == "tool bar":
            if state["chrome"] >= CHROME_BUDGET:
                state["truncated"] = True
                return
            kids = []
            try:
                for i in range(min(acc.childCount, 90)):
                    ch = acc.getChildAtIndex(i)
                    if ch is None:
                        continue
                    r = role_of(ch)
                    nm = name_of(ch) or text_of(ch, 60)
                    if nm and r not in ("separator",):
                        kids.append((ch, r, nm))
            except Exception:
                pass
            title = f'tool bar "{name}"' if name else "tool bar"
            if query:
                kids = [k for k in kids if match(k[1], k[2])]
                if not kids:
                    return
            lines.append("  " * min(depth, 8) + f"- {title}")
            state["chrome"] += 1
            cap = 14 if name == "Standard" or name == "Formatting" else 20
            for ch, r, nm in kids[:cap] if not query else kids[:20]:
                emit(depth + 1, r, nm, ch)
                state["chrome"] += 1
            if len(kids) > cap and not query:
                lines.append("  " * min(depth + 1, 8) + f"… 他 {len(kids) - cap} 個（query で絞る）")
            return

        if role == "status bar":
            return

        if role == "panel" and name == "Properties":
            return  # サイドバー

        emitted = False
        if role not in CONTAINER_ROLES and (label or role in ACTION_ROLES) and match(role, label):
            if label or role in ("combo box", "text", "entry", "password text"):
                extra = ""
                if role in EDIT_ROLES:
                    # 値の無い欄に「（空）」。名前の無い欄は label が中身なので、label を中身に使わない
                    editable = has_state(acc, pyatspi.STATE_EDITABLE)
                    extra = edit_mark(role, editable, text, placeholder_of(acc) if editable and not text.strip() else "")
                    if role == "password text":
                        label = name  # 伏せ字の中身を名前の代わりに出さない
                emit(depth, role, label, acc, extra)
                emitted = True
        elif role in ("frame", "dialog", "alert", "file chooser", "window") and match(role, label):
            lines.append("  " * min(depth, 8) + f'- {role} "{label}"')
            emitted = True
        elif role == "panel" and name and match(role, name):  # ツールバー内の「Font Name」など、名前の付いた部品
            emit(depth, role, name, acc)
            emitted = True

        try:
            n = acc.childCount
        except Exception:
            n = 0
        for i in range(min(n, 60)):
            try:
                ch = acc.getChildAtIndex(i)
            except Exception:
                continue
            if ch is not None:
                walk(ch, depth + (1 if emitted else 0), window=window)

    def walk_menu(acc, depth, budget=[0]):
        # query があるとき: メニューの木を降りて、一致する項目だけ出す
        try:
            n = acc.childCount
        except Exception:
            return
        for i in range(min(n, 60)):
            try:
                ch = acc.getChildAtIndex(i)
            except Exception:
                continue
            if ch is None:
                continue
            r = role_of(ch)
            nm = name_of(ch)
            if nm and match(r, nm) and state["chrome"] < CHROME_BUDGET * 2:
                emit(depth, r, nm, ch)
                state["chrome"] += 1
            if r in ("menu", "menu bar", "popup menu"):
                walk_menu(ch, depth + 1)

    def has_state(acc, st):
        try:
            return acc.getState().contains(st)
        except Exception:
            return False

    windows = []
    wins = []
    try:
        app_count = desktop.childCount
    except Exception:
        app_count = 0
    for ai in range(app_count):
        try:
            app = desktop.getChildAtIndex(ai)
            app_name = (app.name or "").strip()
            for wi in range(app.childCount):
                win = app.getChildAtIndex(wi)
                title = (win.name or "").strip()
                wrole = role_of(win)
                is_dialog = wrole in ("dialog", "alert", "file chooser")
                # モーダル = その窓が閉じるまで、同じアプリのほかの窓は入力を受けない（GTK の STATE_MODAL）
                modal = is_dialog and has_state(win, pyatspi.STATE_MODAL) and has_state(win, pyatspi.STATE_SHOWING)
                windows.append({"app": app_name, "title": title, "role": wrole, **({"modal": True} if modal else {})})
                wins.append({"order": 0 if is_dialog else 1, "app": app_name, "title": title, "win": win, "modal": modal})
        except Exception:
            continue
    wins.sort(key=lambda w: w["order"])  # ダイアログが先
    modal_apps = {w["app"] for w in wins if w["modal"]}
    front = [w for w in wins if w["modal"]]
    if front:
        names = "・".join(f"「{w['title']}」" if w["title"] else "名前の無い" for w in front)
        lines.append(f"［{names}の窓が手前に開いています。同じアプリの後ろの窓は、押したり入力したりできません］")
    behind = [w for w in wins if not w["modal"] and w["app"] in modal_apps]
    others = [w for w in wins if not w["modal"] and w["app"] not in modal_apps]
    for group, blocked in ((front, False), (others, False), (behind, True)):
        if blocked and group:
            lines.append("［ここから後ろの窓（手前の窓の後ろに見えている部分）］")
        state["blocked"] = blocked
        for w in group:
            if state["seq"] >= max_nodes + 200:
                state["truncated"] = True
                break
            walk(w["win"], 0, window=w["title"])
    state["blocked"] = False

    if state["truncated"]:
        lines.append("…(多いので省略。query で絞ってください。表計算は「A1:D8」のようにセル範囲を指定できます)")
    with open(REF_FILE, "w", encoding="utf-8") as f:
        json.dump(refs, f, ensure_ascii=False)
    print(json.dumps({"ok": True, "windows": windows, "snapshot": "\n".join(lines), "count": len(lines), "truncated": state["truncated"], "sheet": state["sheet"]}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
