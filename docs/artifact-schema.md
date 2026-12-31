# WorldSim の成果物の形

`worldsim run / analyze / compare` が `runs/` の下に書くファイルの形。数はすべて JSON の数（時間はミリ秒か、仮想の分）。
記録に入る URL のトークン（`?token=`）と `Bearer` は、書くときに `***` に伏せる（`src/core/records.ts` の `maskSecrets`）。
**例外: `checkpoints/`（§8）は世界の状態そのもの（Pleiad のトークン・メール本文を含む）で、伏せていない。共有・commit しない。**

**記録の版 2**（`run_meta.json` の `record_version: 2`。版の無い・合わない記録は「古い形で読めない」の誤りになる。古い記録との互換は作らない）:

- `run_meta.json`: `record_version`・`goals[]`（Scenario の目標の名前）を足した。`pleiad_commit` / `pleiad_image` は `app_commit` / `app_image` に変えた。
- `metrics.json`: `goals[] {name, reached, at_min}` を足した。`simulation_artifact` は `actor_blocked` に変えた（事実の型も同じ）。
- `facts.jsonl`: `goal_reached {goal}` を足した。`say` に `to`（話しかけた相手。World の人なら id、当てはまらなければ書かれたまま、全員に向けたものは null）を足した。
- `judge.json` の `cause` を 4 分類（下の §4）にし、`work_process_kind` を足した。
- `analysis.json` の `aggregate`: `goals[] {name, reached, n, rate}` を足した。`agent_blocked_rate` は `actor_blocked_rate` に変えた。

## 1. 並び

```
runs/<run_id>/                    worldsim run --runs N
  progress.json                   動かしている処理の進みと終わり方（§3.1）
  summary.json                    Run の要約（試行ごとの終わり方・費用・並列・メモリ）
  trial-01/ .. trial-NN/          1 試行 = 1 つの Compose の世界（project: worldsim-<run_id>-tNN）
  judge.json                      worldsim analyze: 試行ごとの判定 + 試行をまたいだまとまり（k/N）
  analysis.json                   worldsim analyze: 集計（aggregate）・まとまり・自動テストの結果
  digest.md                       worldsim analyze: 人が読む要約（AI は代役であることを明記）
  specs/
    cNN.spec.ts                   直ったら成功する自動テスト（直す前の版で失敗することを確かめたもの）
    rejected/cNN.spec.ts          条件に合わず採らなかったもの
    results.json                  作って確かめた結果（§6）
    world-cNN/                    確かめに立てた世界の記録（out/ に stdout.txt・results.json・失敗時の画面）
  handoff/                        worldsim handoff: 直す側に渡す包み（§13）
runs/<run_id>-verify-cNN-<時刻>/  worldsim verify: 直した版で流し直した Run
runs/compare-<A>-vs-<B>/          worldsim compare A B（--out で変えられる。題名での突き合わせ（--match title）は末尾に -title）
  compare.json / compare.md / recheck.json（見直したとき）
runs/doubts-<文書の名前>/          worldsim doubts（--out で変えられる。§14）
  doubts.json / doubts.md
```

`--runs` を付けない `worldsim run` は、`--out` の直下に 1 試行のフォルダーを作る（Phase 0 と同じ）。

## 2. 1 試行のフォルダー（`trial-NN/`）

| ファイル | 中身 |
|---|---|
| `facts.jsonl` | 事実のログ（客観）。1 行 1 件。下の §2.1 |
| `actors.jsonl` | 手のログ（主観を含む）。1 行 1 手。下の §2.2 |
| `run_meta.json` | 試行の設定と終わり方: `run_id, trial, world, scenario, stop_reason, date /* 世界の日付 YYYY-MM-DD。日付を持つ前の記録には無い */, virtual_start_ms, virtual_end_ms, wall_start_iso, wall_ms, llm_provider, llm_calls, llm_wall_ms, cost_usd, limits, record_version, goals, app_commit, app_image, ai_stand_in, infra`。Phase 2b: 分岐の Run には `branch`（§8.3）、Checkpoint を取った Run には `checkpoints[]`（§8.2 の要約）。`infra` に `desktop_workstation_build_ms` / `desktop_workstation_build_cached` |
| `checkpoints/<id>/` | この試行の中で取った Checkpoint（世界の状態そのもの）。**共有・commit しない**。§8 |
| `restore_check.json` | 分岐の Run だけ。戻した世界が Checkpoint の時点と同じかの突き合わせ（§8.4） |
| `metrics.json` | 規則で数えた指標（`analyze.ts`）: `outcome {completed, completion_min}`（終わりまで進んだか）, `goals[] {name, reached, at_min}`（目的を果たしたか）, `virtual {date, start, end, elapsed_min}`, `cut?`（予定した所まで動かなかったときだけ。下）, `rates {app_errors, app_error_rate, outside_target_rate, retries}`, `memory {notes, rereads, reread_ratio /* 読み直し ÷ 全部の手 */, alternation_loops /* 交互ループの数 */, alternation_reads /* ループの中の読み直し */}`, `ai_stand_in {calls, cost_usd}`, `absence {<actor>: {unable_min /* 欠勤で動けなかった仮想の分 */, held_mails}}`（欠勤が無ければ `{}`。分岐の Run は分岐の時刻から数える）, `llm`, `steps`, `browser_ops`, `actor_blocked`, `app_signals`, `friction_signals`, `driver_signals`, `mails`, `files`, `infra` ほか |
| `digest.md` | 規則で拾った摩擦の候補（Judge の判定は Run の `digest.md`） |
| `judge.json` | この試行の Judge の判定（§4 の `TrialJudgement`） |
| `resolved_world.json` / `scenario.json` | 使った World（解決済みの commit・イメージ）と Scenario。spec の世界を同じ状態で作り直すのに使う |
| `mails.json` / `shared_files.json` / `outputs/` | 終わったときのメール箱・共有フォルダーの中身 |
| `screenshots/NNN-<actor>.jpg` | 画面の写真（画面が変わったとき・失敗したとき） |
| `snapshots/NNN-<actor>.txt` | ブラウザーの手の後のアクセシビリティのスナップショット（題・URL・ツリー）。spec を書くときに使う |
| `pleiad.log` | Pleiad のコンテナのログ |

`stop_reason`: `stop_condition`（Scenario の終わりの条件を満たした）/ `stop_time`（仮想の終わりの時刻）/ `quiescent`（誰も動かず、起きる Event も無い）/ `limit:<上限の名前>`（`limit:max_run_cost_usd` はまとまりの費用の上限）/ `aborted`。

呼んだ AI の口は `llm_provider`（`claude-api:<モデル>` / `claude-cli:<モデル>:<プロファイル>` / `scripted`）。AI の代役の口は `ai_stand_in.provider`、評価役の口は `judge.json`・`specs/results.json` の `provider`、Compare の突き合わせは `match.provider`。

### 2.1 `facts.jsonl`（事実）

共通: `id`（`f0001` から試行の中で通し）・`t`（仮想時刻 ms、0 時起点）・`tc`（仮想時刻 `HH:MM:SS`）・`w`（実時刻 ISO）・`type`。

| type | いつ |
|---|---|
| `run_started` / `run_finished` / `run_error` | 始まり（設定・上限・AI の代役）・終わり（`stop_reason`）・落ちた。分岐の Run の `run_started` には `branch`（§8.3）が付き、`t` は分岐の時刻から始まる |
| `clock_checked` | 職場の時計を確認できないコンテナの名前を `unsynced_clocks` に記録。試行全体の一覧は `run_meta.json` の同名の項目に残す |
| `busy_wait` | アプリの裏の処理（World の `web.busy`）を、時計を本物の時間に合わせて待った。`service`、`began`（待ち始めた仮想時刻 ms）、`real_ms`（待った実時間）、`ended`（`done` = 処理が終わった / `check_failed` = 確かめられなくなった / `run_end` = Run が先に終わった）。1 続きの処理に 1 件 |
| `busy_wait_limit` | その待ちが上限（`timeout` 秒）に当たり、処理が終わらないまま時計を進めた（`service, began, real_ms, timeout`）。当たったアプリの一覧は `run_meta.json` の `busy_wait_limits` に残す（無ければ項目ごと無い） |
| `busy_check_failed` | 処理中かを確かめるコマンドを、途中から動かせなくなった（`service`）。続く間は 1 件だけ |
| `infra_ready` | 世界が立った（ビルドと起動の時間） |
| `ai_stand_in_ready` | AI の代役の中継がつながった |
| `event_fired` / `stop_condition_met` | Scenario の Event が起きた / 終わりの条件を満たした |
| `mail_sent` / `mail_received` | メール。Scenario の出来事と自動返信の `mail_sent` は、`actor` の代わりに `by`（`event:<id>` / `auto_reply:<actor>`） |
| `actor_absent` / `actor_returned` | 欠勤と復帰。`actor_absent`: `actor, event_id`、手の途中なら `finishing_ms`（その手が終わるまでの時間。その後でいなくなる）。分岐の時点で欠勤していた人は、分岐の始めに `carried_over: true` で残す。`actor_returned`: `actor, event_id, absent_ms, waiting_mails[]`（欠勤中に届いて待っていた mail_id） |
| `mail_held` | 欠勤中の人にメールが届いた（`actor, mail_id, from, subject`） |
| `file_created` / `file_modified` | 共有フォルダーのファイル。デスクトップのアプリ（LibreOffice など）が保存したときは `actor, step, path, via: "gui", bytes` |
| `checkpoint_taken` | Checkpoint を取った（`id, trigger, virtual_t, dir, sizes, timings, mail_count, fired_events`）。§8.2 |
| `checkpoint_missed` | 指定した Checkpoint の条件に、Run が終わるまで当たらなかった（`id, reason`） |
| `branch_restored` | 分岐の Run で、戻した世界の突き合わせが済んだ（`checkpoint, virtual_t, ok, checked, failed[], restore`）。`t` は分岐の時刻 |
| `action_result` | Actor の 1 手の結果（`actor, step, ok, error_code?`） |
| `app_event` | 組み込む側が足した手で起きた事実（`actor, step, action`（手の名前）`, event, data?`）。条件の `app_event` が読む |
| `screenshot` | 画面の写真を撮った |
| `http_error` / `request_failed` / `nav_failed` / `js_console_error` / `js_page_error` / `js_dialog` | 対象のアプリの通信・JS のエラー（Workstation のブラウザーで拾う）。手と手の間に起きた分には `step` が無い |
| `outside_target` | 対象外の URL へ移った |
| `ai_request` / `ai_reply` | 対象アプリの中の AI（代役）への依頼と返事 |
| `actor_blocked` / `llm_retry` | 記録の仕組みの側の詰まり（返事の形・ref の誤りなど）/ LLM の呼び直し |
| `repeated_action` / `no_visible_change` / `same_screen_dwell` / `screen_changed_while_waiting` | 同じ手の繰り返し・押しても画面が変わらない・同じ画面に居続けた・待つ間に画面が変わった |
| `say` / `note_written` | 人どうしの発言（`to` = 話しかけた相手、`heard_by` = 声が届いた人。手を止めたとは限らない、`absent[]` = 欠勤で聞けなかった人。居なければ無い）/ 自分のメモ（作業の記憶） |
| `goal_reached` | 目標（`goals`）に初めて達した |
| `work_time` | 仕事を始めるきっかけになった操作の記録。`actor`（操作した人）、`name`（仕事）、`people`（本人を含む参加者）、`start`・`end`（予定の開始・終了時刻）、`minutes`（所要分数） |
| `actor_woke` | `behavior: reactive` の Actor が、メール・声かけで起きた（`actor, unread, heard`）。起きていない間は手を打たない（LLM を呼ばない） |
| `actor_gave_up` / `actor_finished` / `actor_step_cap` | Actor が諦めた・終えた・手数の上限 |
| `action_unfinished` | 試行の終わりに、まだ終えていなかった手（`actor, action, desc, began`） |
| `limit_exceeded` | 試行の上限（LLM の回数・実時間・費用）に当たった |

### 2.2 `actors.jsonl`（手）

`step`（試行の中で通し）・`began`（取りかかった時刻）・`t`（手を終えた時刻。書いたものが届く時刻）・`tc`・`w`・`actor`・`pace`（`began` から `t` までの人の時間。`read`・`type`・`think`・`operate`・`speak` がミリ秒、`read_chars`・`reread_chars`・`scanned`・`typed_chars`・`copied_chars`（打った字のうち写し）・`pasted_chars`・`switches` が量）・`observation_excerpt`（見たものの抜粋）・`thought`（考え。主観）・`action`（選んだ手。`{type, ...}`）・`result`（結果の文）・`llm {wall_ms, input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens, cost_usd}`・`blocked?`・`screenshot?`・`snapshot?`。

観察の正本は `observation.blob`、操作の返事の全文は `response`。秘密を伏せた文の SHA-256 で `blobs/` を指す。`readBlob(store, hash)` が展開して指紋を照合する。直前の画面を圧縮辞書に使うので、記録の移動時は `snapshots/` も一緒に残す。画面の範囲は `observation.screen`、直前の結果の範囲と手番号は `result` と `resultOf`、声の事実番号は `heard`。範囲は JavaScript の slice と同じく先頭を 0 とし終端を含まない。`omitted` は画面の行または返事の文字の省略範囲で、終端不明なら null。

組み込む側が足した手（[architecture.md](architecture.md) の「組み込みの口」）は、`actors.jsonl` の `action` が `{type: "app", name, args, seconds?}`、`action_result` の `action` が手の名前・`kind` が `app`。失敗は `error_code` の `APP_REJECTED`（アプリが断った）か `APP_ERROR`（投げた）。手から送った知らせは `mail_sent`（`by: "app:<手の名前>"`、差出人 `app@example.test`、本文 `body` と操作した人 `author`）。中止で止まった試行の `stop_reason` は `aborted`。

ブラウザーの手（`src/core/actions.ts`）: `goto {url}`・`click {ref}`・`fill {ref, text, paste?}`・`select {ref, option}`・`press {key}`・`pick_files {paths}`（ファイルを選ぶ窓で選んだ場所。文字列か配列）・`cancel_pick`（その窓を何も選ばずに閉じた）・`look`。選んだ場所は `action_result` の `desc` にも入る（6 件目からは件数）。選べなかったときの `error_code` は `NO_PICKER`・`PICKER_OPEN`・`PICK_NOT_FOUND`・`PICK_OUT_OF_REACH`・`PICK_WRONG_KIND`・`PICK_ONLY_ONE`。

デスクトップの手（`kind: desktop` の Workstation だけ。`src/core/actions.ts`）: `gui_open {target}`・`gui_look {query?（名前の絞り込み、またはセル範囲 `A1:H20`）, max_nodes?}`・`gui_click {ref}`・`gui_type {text}`・`gui_key {key}`・`gui_save`・`gui_windows`・`gui_shot`。画面の写真は、ブラウザーの手と同じ `screenshots/NNN-<actor>.jpg`（画面が変わったとき・失敗したとき）。`gui_look` の結果（窓の一覧と部品の要約）は `result` の文に入る。ref（`a1`…）は直近の `gui_look` の間だけ有効で、古い ref は `BAD_REF`、押せなかったときは `GUI_ERROR`（`action_result.error_code`）。`metrics.json` の `desktop_ops {total, ok, success_rate, failed_by_code, avg_rtt_ms, by_action: {gui_*: {total, ok}}}` が、`action_result.kind: "desktop"` の成功率を数える（デスクトップの無い試行は `total: 0`）。`digest.md` にも 1 行出る。

### 2.3 予定した所まで動かなかった 1 日（`cut`）

上限（`limit:*`）か人の手（`aborted`）で打ち切られた試行と、先に止まった人（`actor_step_cap`・`actor_gave_up`）のいる試行の `metrics.json` にだけ付く。どの時刻まで動いたかは `virtual.end`、なぜ止まったかは `stop_reason`。

`cut {until, missed[] {id, at, kind, to[], subject?}, people[] {actor, at}}`

- `until`: 予定した終わりの時刻（`stop.at`）。
- `missed[]`: 時刻の決まっている出来事のうち、届かなかった物。条件（`when`）の出来事は、起きるはずだったかが決まらないので入れない。
- `people[]`: その日より先に止まった人と、止まった時刻。

`cut` のある試行で達していない目標は「しなかった」とは言えない。`digest.md` も同じ `cut` から書く。

## 3. `summary.json`（Run）

`run_id, world, scenario, runs, concurrency, concurrency_reason, wall_ms, serial_wall_ms_estimate`、`stopped?`（途中で止めた Run だけ `true`。始めていなかった試行は `trials[]` に入らない）、
`memory {host_total_mb, host_free_start_mb, host_free_min_mb, containers_peak_mb, samples}`、`budget? {limit_usd, spent_usd}`（`--max-run-cost-usd` を付けたとき。上限に達して始めなかった試行は `stop_reason: limit:max_run_cost_usd`）、
`trials[] {run_id, trial, day? /* 資料から作った職場の、何番目の 1 日か */, loaded /* World と Scenario を読み込んだ時刻（ミリ秒） */, stop_reason, out_dir, steps, llm_error_steps, llm_calls, cost_usd, wall_ms, llm_share, browser_op_success_rate, actor_blocked_rate, status, error?, at? /* 失敗した試行が最後に動いた、世界の中の時刻 */, completed, completion_min, cut? /* §2.3 に、止まった時刻 at を足した物 */}`、
`totals {llm_calls, cost_usd, ai_stand_in_cost_usd, ai_stand_in_calls, input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens}`。

1 つの Run に、同じ World の違う Scenario の試行が並ぶことがある（`intake` のいくつかの 1 日。`run --runs N` に `--scenario` をいくつか渡しても同じ）。`--append` は、もうある Run の後ろに試行を足す。足している途中で止めると、足した分を消して前のままにする。途中で止めた Run（`stopped`）には足せない。`scenario` は 1 つ目の名前で、試行ごとの Scenario は `trial-NN/scenario.json`。まとまり・見直し・手間と疲れ・目標の割合・課題の回数 `n` は、同じ名前の Scenario の回だけで数える。

試行の `llm_error_steps` は AI 呼び出しの失敗で人物が手を決められなかった回数。送り直して決まった手は含めない。

### 3.1 `progress.json`（Run）

`--runs` を付けた `run`・`intake`・`analyze` の処理が、動いている間に書く。書くのは 1 つの処理だけで、次の処理が始まると書き直す。読むのは `readRunProgress`（`src/run-progress.ts`）。

`stage(run/analyze), status(running/ok/error/stopped), pid, started(今の段を始めた時刻), studio?(Studio が起こした), intake?(取り込みの名前), analyze?(Run の後に続けて分析する), days?[](この処理が動かす 1 日), n?(1 日ごとの回数), before?(前からある試行の数), concurrency?, trials?[] {trial, day?, started, ended?, error?}, steps? {done, total}(分析の済んだ数と全部の数)`

- 動いている間、処理はファイルの時刻を 2 秒ごとに進める。`running` のままで、処理が無いか、時刻が 1 分進んでいなければ、途中で落ちたものとして `stopped` と読む。
- `steps` は、試行ごとの判定・1 日ごとのまとめ・（資料から作った職場なら）資料との照らし合わせを 1 つずつ数える。

## 4. `judge.json`（Run）

判定できなかった試行は `status: "failed"` と `llm.error` を残し、再現率の分母 n から除く。未判定があると analyze は失敗で終了する。同じ設定で再実行すると失敗分を判定し直す。比較・受け渡しは判定が揃ってから行う。

```ts
RunJudgement { run_dir, model, provider?, n, trials: TrialJudgement[], clusters: Cluster[],
  burdens?: { id? /* b1.. */, trial /* 1 日を見せた回 */, actor, title, text, kind: "effort"|"strain", quotes: string[], spans: {from, to, case}[], count /* 表れている量 */, ask,
    rechecks?: {trial, key, result, facts, reason, shows? /* 1 日を見せた回だけ */}[],
    wrote? /* count が copy・type のときだけ */: {trial, spots: {at /* 書いた物 w1.. */, lines: string[] /* "4"・"6-12"・"15-20.2" */, unsure?: string[]}[]}[] }[],  // 人の時間が記録にあるときだけ。rechecks は全部の試行の見直しで、前の版の判定には無い
  recorded?: { id /* r1.. */, key /* 規則の側の見分け */, title, actor, trial /* 大きさが真ん中の回 */, asks: {to, text}[], seen: {trial, text, steps, facts}[] /* 規則が拾った回 */, rechecks?, wrote? /* burdens と同じ形 */ }[],  // 記録から規則で拾った課題。前の版の判定には無い
  llm {calls, cost_usd, wall_ms, error?} }
TrialJudgement {
  trial, dir, model, status: "ok" | "failed", findings: Finding[], rejected: {finding, reason}[], llm {calls, cost_usd, input_tokens, output_tokens, wall_ms, error?},
  dropped?: {finding, reason}[],                                                                          // 確かめる段で落としたもの（理由つき）
  input? { rows_total, compressed, chars },
  fixes?  { severity_changed, cause_changed, visual_changed?, merged?, split? },                          // 後処理で直した件数（visual_changed は画面確認で app_ux から変えた件数。merged / split は確かめる段でまとめた・分けた件数。merged は同じ受け渡しの課題をまとめた分も含む）
  visual? { candidates, checked, changed, images, image_bytes, snapshot_fallback, llm_calls, cost_usd, wall_ms }   // app_ux の画面確認（Phase 3b）
}
Finding {
  title, signature,                       // signature = 試行をまたいで見比べる短い名前
  cause: "app_ux" | "system_error" | "work_process" | "simulation_artifact",   // simulation_artifact は模擬の都合。課題の数に入れない
  work_process_kind?: "miscommunication" | "waiting_for_confirmation" | "person_dependency" | "workaround" | "duplicate_or_rework",
  severity: "high" | "medium" | "low",    // Phase 2c: Judge は書かない。effect と、挙げた手の数・記録で測った失った時間で、こちらが決める
  effect?: "goal_not_reached" | "needed_help" | "left_wrong" | "detour" | "minor" | "screen_only",  // left_wrong = 間違い・抜けが直されないまま終わった
  actor, steps: number[],
  evidence { facts: string[] /* facts.jsonl の id。1 つ以上 */, screenshots: string[], time, quotes?: string[],
             shows?: {fact, quote, key?, lacks?, undone?}[] /* 題が言うことを示す、記録の中の文。fact はその文の行、key は quote の中の決め手の言葉、lacks はその物に無いと言う言葉 */ },
             /* undone: {who, did: "open" | "send", to, before?, about?} しなかったこと。to は開かなかった物か送らなかった相手、before はその前にしなかったと言う物を書いた事実、about は送った連絡に無い言葉 */
  observed /* 事実から言えること */, actor_view /* Actor の考え（主観） */, impact,
  root_cause, fix,                        // 何がそうさせたか（1 件に 1 つ）と、防ぐために変える 1 つのこと。まとめるかはこの 2 つで決める
  asks?: {to, text}[],                    // 現場の誰に、何を聞けば確かめられるか
  detour?: { steps, minutes },            // steps に挙げた手の数と、失った時間（分）。その課題が無ければ要らなかった時間だけで、測れなければ 0
  severity_basis?: string,                // 重さをどの基準で決めたか（文）
  severity_by_judge?: "high" | "medium" | "low",   // Judge が書いた重さが基準と違ったときだけ残す（古い Judge の出力を読んだとき）
  revision?: { before, reason },          // 訂正した項目の元の値（分割時は分割前の本文）と理由。訂正後は各項目に反映
  simulation?: "explained"|"possible"|"no", // 世界の説明にある模擬だけで説明できる・ありうる・違う。possible は実物での確認が必要な課題として残す
  cause_check?: { result: "kept" | "changed", from?, to?, reason? },   // 確かめる段（または試行をまたいだ多数合わせ）で cause を直したか
  visual_check?: { input: "image"|"snapshot"|"none", result: "human_reproducible"|"designed_behavior"|"worldsim_artifact"|"uncertain"|"unavailable", screenshots: string[], reason?, screen?, element? },   // app_ux 候補の画面確認（Phase 3b）
  cause_key?: { key, cause, subject, element, mechanism, basis: "rules"|"fallback", rule?, matched_on?: "primary"|"secondary" }   // 原因での突き合わせの鍵（Phase 3b）。matched_on = 規則が題名・signature・画面確認の画面/部品で当たったか（primary）、observed・事実で当たったか（secondary）
}
Cluster { id: "c1".., title, cause, severity, members: {trial, index}[], trials: number[], k, n, rate /* k/n */, not_reached?, unknown?, rechecks?: {trial, key, result, facts, reason}[], wrote? /* burdens と同じ形 */, asks?: {to, text}[], cause_key?, cause_keys?: string[], signatures?: string[] }
```

- 根拠の事実の id が記録に 1 つも無い判定は `rejected` に入れ、採らない（主観だけの判定を落とす）。
- まとまりは、原因と直しが同じものを LLM で作る（同じ試行の 2 件は入れない。1 試行だけなら LLM を呼ばない）。答えが壊れていれば `signature` の一致でまとめる。模擬の都合を除き、全部の課題を全部の試行で見直す（1 試行だけでも見直す）。
- `title` は数えた全部の試行で本当になる言い方。起きた試行と違えば言い直し、それでも合わない試行は `members` から外す。`members` は初回の指摘。ほかの見直した試行は `rechecks` に試行番号・判定・根拠・理由を残す。判定は 比較の `recheck.json` と同じ 4 通り。`trials` と `k` は見直しで起きたと分かった回も含む。`n` は場面未到達（`not_reached`）と不明（`unknown`）を除いた数。見直しの呼び出しに失敗したら割合を出さず、再試行を求める。
- 手間・疲れ（`burdens`）も、まとまりと同じ見直しと題の言い直しを通す（同じ呼び出しの中で聞く）。1 回分の 1 日の並びから挙がっただけなので、その回でも起きたかから聞き、起きた回は全部 `rechecks` の `result: "occurred"` で決める。`title`・`text`・`ask` は、記録と違えば直したもの。1 回だけの Run でも見直す。
- 記録から規則で拾った課題（`recorded`）も、同じ見直しと題の言い直しを通す（同じ呼び出しの中で聞く）。規則が拾った回も、拾わなかった回も `rechecks` で決める。同じ形の物をはじめから書いた課題は、どれが同じ形かを見直しで挙がった手で決め、回数と時間は規則で数え直す。`recorded` の無い前の判定は、これまでどおり規則の結果をそのまま使う。
- `wrote` は、書いた時間で大きさを言う課題だけにある。回ごとに、その人の書いた物（`at`。記録の順に w1..）のうち、題が言う所の行と切れ目（`lines`）と、入れるかが読み方で分かれる所（`unsure`）。分はここに入れず、分析の段が、挙げられた所の字の割合だけを書いた時間から取って出す。`spots` が空なら、書くことを言わない題か、所を決められなかった回（記録に無い番号の答えも空にする）で、その回の分は数えない。規則が拾った回は、規則が数えた物の全部なので `wrote` が無い。`wrote` の無い前の判定は、これまでどおり挙がった手の全部で測る。
- まとまりの `asks` は、見直しで直した聞くこと。記録に無い動きを前提にしていた時だけ付き、無ければ初めの指摘の `asks` を使う。画面の表示の指摘（`evidence.quotes`）は、引いた文の全部が同じ画面に出た試行を、AI の答えによらず起きた回に数える。
- 見直しは、困る人（画面の課題を除く）に起きた回だけを起きた回とし、題が言うことを条件に分けて、条件ごとに、それを示す手か事実と記録の言葉を挙げさせる。言葉だけを読んで条件のとおりと言えないもの・示す行の無いもの・「した」と言う動きなのにそれをした手の無いもの（本人の知識や決まりに書いてあるだけのこと）は、題と違う所として扱う。違う所があれば題を言い直し、言い直した題も条件に分けて全部の試行と照らす。1 つでも示されない条件が残る試行は、AI が合うと答えていても数から外す。
- AI（Pleiad の中のエージェント）の返事の中身は代役が作っているので、返事の中身から来た詰まりは `simulation_artifact` に分ける。
- **重さの基準（Phase 2c、`SEVERITY_RULES`）**: `high` = 目的に届かなかった（`goal_not_reached`。その手のあと同じ Actor の手が max(3, 全体の 20%) 以内で、記録で確かめられたもの）・人の助けが要った（`needed_help`。挙げた手か直後の 3 手に `say` / `send_mail` がある）・間違いや抜けが直されないまま終わった（`left_wrong`。挙げたファイルが、挙げていない後の手で書き直されていないもの）・失った時間が 10 分以上。`medium` = 挙げた手が 3 手以上。`low` = それ未満。`steps` が無く確かめられないものは `medium`。失った時間は、課題の一覧に出す大きさと同じ測り（`issue-finds.ts` の `lostIn`）で、待った・書き直した・同じ中身をもう一度書いた・答えの無い所を探した時間のうち、一番長いもの。何人もが失っていれば、一番長く失った社員 1 人の分で、足さない。間違いのある物をはじめに書いた・読んだ時間は、間違えなくても要るので数えない。
- **`left_wrong` を選ぶとき**: 終わりの時点の記録で確かめられることに限る。残った成果物か送った連絡の中身が、渡された資料・決まり・ほかの成果物と合わないか、要ると書いてある知らせが送られていないとき。後で困るはずという推測だけのもの、成果物か連絡の中で「未定」「確かめてから見直す」のように断ってあるものは選ばない。途中で気づいて直したものは `detour`。確かめる段でも、同じ決め方で見直す。
- **確かめる段**（actorId `judge-verify`）: 候補の本文と根拠の行（挙げた事実と手）、職場の人（初めから知っていることを含む）と終わり方、人をまたいだ用件の流れを渡し、落とす・まとめる・分ける・cause と `work_process_kind` を直す。答えが読めない候補はそのまま残す。原因を直せば無くなる手・待ち・間違いを、記録の手の番号か事実の id で 1 つも挙げられない候補は、`dropped` に移す（挙げたものは結果に残さない）。`effect` の `minor` は前の判定を読むためだけに残し、新しい判定では選ばせない。さらに、同じまとまりの cause は試行をまたいだ多数に合わせる（同数なら変えない）。拾う段は actorId `judge`（ソフトを見る目）と `judge-work`（仕事の流れを見る目）。候補の `steps` が空なら、根拠の事実が起きた手で補う。
- **app_ux の画面確認（Phase 3b）**: `cause: app_ux` の候補だけ、その手の画面の写真（既定 2 枚。写真の無い手（失敗したクリックなど）は、同じ Actor がその前に最後に撮った画面で補い、手の順に並べて先頭と末尾から均等に採る）を画像として渡し（CLI は `--input-format stream-json`、API は base64 の image）、「画面を目で見ている人でも同じことが起きるか」を確かめる。`designed_behavior`（設計どおりで人に意味と進め方が分かる）または `worldsim_artifact`（WorldSim の見え方・ドライバーの差）なら cause を `simulation_artifact` に変え、`observed` に「WorldSim の見え方の差」と分かる理由を残す。画像を読めないときは snapshot の文字で確かめ（`input: snapshot`）、両方無ければ LLM を呼ばず `unavailable`。
- **cause_key**: Compare のために、cause・画面/対象・要素・仕組みから作る鍵。オンボーディングのモーダル・送信ボタンの被り・ログイン方法・実在しないメール id・足りない世界の情報・AI の代役の文面などは規則で同じ鍵にし、当てはまらないものは signature/title を正規化した fallback にする。`work_process` は言葉の規則に当てず、いつも fallback にする。
- 時系列は全件を渡す。4 万文字を超えると同じ人の連続入力をまとめ、短くなった場合に compressed を true にする。時系列と画面はそれぞれ約 8 万文字ずつに分ける。
- 画面を見る `judge-screen` は、操作した部品と操作後の表示から引用した原文を `evidence.quotes` に残す。人物が止まらなかった `screen_only` は重さを low、遠回りを 0 とし、写真の再確認を省く。
- 既存の Run を、元の `judge.json` を触らずに別の場所へ判定し直すのは `scripts/rejudge.mjs`（`--out`）。

## 5. `analysis.json`（Run）

`aggregate`:

| 項目 | 意味 |
|---|---|
| `n, completed, completion_rate` | 試行数・終わりの条件を満たした試行・その割合 |
| `completion_min_median`, `completion_min[]` | 完了までの仮想の分（完了した試行だけの中央値）・試行ごと（未完了は null） |
| `app_error_rate` (`app_errors / browser_ops`) | HTTP/JS のエラー ÷ ブラウザーの手 |
| `outside_target_rate` | 対象外の URL への移動 ÷ ブラウザーの手 |
| `retries_total`, `retries_per_trial[]` | 同じ手を続けて繰り返した回数（wait を除く） |
| `actor_blocked_rate` | 記録の仕組みの側の詰まり ÷ 全部の手 |
| `goals[] {name, reached, n, rate, cut?}` | 目標ごとの、達した試行の数と割合。`cut` は、達していない試行のうち途中で止まった数（しなかったとは言えない） |
| `cuts[]?` | 予定した所まで動かなかった試行（§2.3 の `cut` に `trial, at, stop_reason` を足した物）。無ければ、全部が最後まで動いた |
| `notes_total`, `reread_ratio` | 自分のメモの数・同じメール/ファイルの読み直し ÷ 読む手（`read_mail` + `read_file`）。Phase 1 の報告の「読み直し 10〜18%」は ÷ 全部の手（各試行の `metrics.json` の `memory.reread_ratio`）で、分母が違う |
| `alternation_loops`, `alternation_reads` | 交互ループ（同じ Actor が 2 つの読み先を A,B,A,B… と往復して読み直した）の数・その中の読み直しの数（全試行の合計） |
| `cost {actor_usd, ai_stand_in_usd, judge_usd, spec_usd, doubts_usd /* 決まりの迷い */, total_usd, per_trial_usd[]}` | 費用（USD。`cli` は claude が返す換算額、`api` は単価の表からの計算） |
| `tokens {actor_input, actor_output, actor_cache_creation, actor_cache_read}` | Actor のトークン |
| `llm_calls {actor, ai_stand_in, judge, spec}` | 呼んだ回数 |

`burden`: 手間と疲れ（課題とは別の種類）。`{trials, total, worked, extra /* 疲れで増えた分の内訳 */, longest, breaks, late, interruptions, cases: {actor, title, minutes, read_chars, typed_chars, copied_chars, scanned, switches, interruptions, waited_min, away_min}[]}`。値は、届いた用件に一番多く手を付けた試行の中央値で、時間は分。`interruptions` は仕事の途中で届いた連絡の回数。`digest.md` にも係数の幅と出どころを付けて出す。

`wall_ms`・`judged`: この分析にかかった時間（ミリ秒）と、その中で判定した試行の数（前の判定を使い回した試行は数えない）。Studio が、次の分析の残りを見込むのに使う。

`issues`: 画面と `digest.md` に出す課題（`src/core/issues.ts` の `IssueView`）。組み立て方は [`architecture.md`](architecture.md) の「課題を組み立てる」。時刻は仮想ミリ秒、長さは分。

```ts
IssueView {
  issues: { id, kind: "effort"|"strain"|"doubt"|"gap"|"app", title, actor /* 困る人。size が時間なら、その時間を失った本人 */, work /* 用件の題 */, said? /* 用件が、件名の無い発言から始まるとき。話した人と相手 */: {from, to: string[]},
            size: {of, value, unit /* of ごとに 1 つ。時間が測れないか、待ったのが職場の外の人だけの blocked は trials（起きた回の数） */}, counted? /* 大きさに数えた所の、evidence の回の 1 日の中の位置。割り込みと、席を立つ課題だけ */: {from, to}[], evidence /* 種類ごとの形。無ければ null */, asks: {to, text}[] /* 現場で聞くこと */,
            trials /* 起きた回 */, n, refs: {trial, steps, facts}[], cluster? /* 評価役のまとまり */, note? /* AI が 1 日を見て書いた、その回で起きていることの説明 */: {trial, text},
            weight? /* 並べるのに使った値を、1 番を 1 とした割合。1 番の値が 0 なら無い */,
            seen? /* 資料から作った職場だけ。run 動かして・paper 資料に・both 両方・elsewhere よそで */, paper? /* 資料の中の同じ困りごと */: {doc, at, quote}[], guess? /* 根拠が触れている、推測で置いた物 */: string[], folded? /* 後ろにまとめるもの */ }[],  // 並びは出す順
  rules: { doc, clauses: {id, text, words? /* text の中の位置 */, level: 0..3, scene?, ways?, asks?}[] }[],  // 迷いを調べたときだけ
  days: { trial, actor, acts: {from, to, act, title, steps}[], interrupts, dues, strain: {t, v /* 1 が疲れの無いとき */}[] }[],  // 人の時間が記録にあるときだけ
}
```

- `title` は、`trials` の全部の回で本当になることだけを言う。
- 評価役と AI が挙げた課題の `evidence` に出る文は、挙げられた引用（`shows`・`quotes`）のうち記録と 1 字ずつ合ったものだけ。文の `words` は、決め手の言葉の位置。合うものが無ければ、書類の `fields` は空で、名前だけを出す。
- 記録に無いと確かめたことは、文とは別に、その書類（`Doc`）か連絡の `lacks` に入れる。無ければ欄も無い。前の分析は、「〜が無い」「〜は開いていない」という文を `fields` か `text` に持つ。
  - `{of: "word", word}` その物に言葉が無い。`{of: "open", who, after?, before?}` `who` が開いていない（`after` は、自分で書いた `write`・書き直した `rewrite` 後のこと）。`{of: "send", from, to, word?, both?, before?}` `from` から `to` への連絡が無い（`word` があれば、連絡にその言葉が無い。`both` は、`to` から `from` への連絡にも無い）。`before` は、その物を書く前に限った話のときの、物の名前。
- 連絡の `seen` は見た時刻。社員が最後まで開かなければ `null`。社員でない人に送ったとき・開かずに返事をしたときなど、見たかを言えなければ欄が無い。
- `counted` は、割り込みなら届いた時刻（`from` と `to` が同じ。数は `size.value` と同じ）、席を立つ課題なら立った 1 回ずつ（足した長さが `size.value`）。`days` の `interrupts` は、同じ数え方の 1 日の全部。前の分析には無い。
- 書類の絵（`evidence.type` が `docs`）の `actor` は書いた人で、困る人と違うことがある。`outputs` の `of` は、`min` が課題の大きさ（`size.of`）のどの量に入っているか。入っていない分（どうしても書く 1 か所・書き終えるまでの全部の時間など）は `null`。前の分析には欄が無い。
- 1 日の線（`evidence.type` が `day`）の `span.cases` は、休むと遅れる用件か、締め切りの重なる用件の題。
- 人は社員の id。職場の外の人は、差出人の名前。引けなければ「〈連絡の題〉を送った人」のように、文で指す。id やアドレスのまま画面に出すことは無い。
- 決まりの文書を渡す（`analyze --rules`）と、Run のフォルダーに `doubts.json`・`doubts.md`（§14）も置く。次の分析では、渡さなくてもそれを使う。

`clusters`: §4 の `Cluster[]`。`specs`: §6 の `SpecsReport`（`--specs none` なら null）。

## 6. `specs/results.json`

```ts
SpecsReport { run_dir, image, model, provider?, min_k, convention, specs: SpecResult[], skipped_clusters: {cluster, title, reason}[], llm {...} }
SpecResult { cluster, title, rate, k, n, file, app, status, reason?, expected: string[], setup: string[], events: string[],
             attempts: {status, duration_ms, reason?, error?}[], duration_ms, error? }
```

- テストの向き: 直ったら成功し、直る前は失敗する。開く先は環境変数 `APP_URL` だけで、WorldSim には依存しない（`APP_URL=<入口の URL> npx playwright test cNN.spec.ts` で、アプリのリポジトリに置いて流せる）。直ったら成り立つことの確かめは、`expect` の説明を「期待: 」で始める。
- 選ぶまとまり: `app_ux` か `system_error`・`k ≥ min_k`（既定は N≥2 なら max(2, ⌈N/2⌉)）・多くて 3 件。`app_ux` は、さらに `visual_check.result: "human_reproducible"` の試行があるものだけ。
- 開くアプリ（`app`）: 課題の手の画面の URL が指すサービス。
- 確かめ: まとまりの最初の試行の `resolved_world.json`・`scenario.json` から**まっさらな世界**を立て、課題の手までに起きた事前設定の出来事（`events`）だけを起こして、`worldsim/specrunner` のコンテナ（同じ内部ネットワーク）で直す前の版に向けて走らせる。
- `status`: `adopted` = 「期待: 」の確かめで失敗した（採用）/ `rejected` = 通った・期待の確かめより前で失敗した・確かめの対象の要素が見つからない・時間切れ・書き方がきまりに合わない（理由は `reason`）/ `written` = `--specs write`（走らせていない）/ `error` = 走らせられなかった。採用できなければ、理由と失敗した時点の画面を渡して 2 回まで書き直させる（`attempts` に残す）。
- テストを書くときの注意と、事前設定の状態の説明は、アプリの部品（`src/parts/` の `testNotes`・`stateText`）が持つ。

## 7. `compare.json`

```ts
CompareResult {
  target?: string,                        // 事前に指定した A の課題番号。単独で判定し、先頭に表示する
  a, b,                                   // run_id
  trials: {a, b},                         // 試行の数
  decision: { result: "yes"|"no"|"check"|"unknown", text, rows: {label, items: {text, count?, severity?}[], more}[] },  // 入れ替えてよいか。ほかの値だけから作る。compare.md と画面は読むたびに作り直す
  metrics: {name, a, b, delta /* b−a */, better: "a"|"b"|"same"|null, verdict: "better"|"worse"|"unclear", p, more_runs?, note}[],
  goals: {name, a: {k, n}, b: {k, n}, p, verdict: "better"|"worse"|"unclear", more_runs?: number|null}[],
  burden?: { verdict: "a"|"b"|"same"|"unclear" /* 並べ方を入れ替えると答えが変わる */|"unchecked" /* AI を使わない指定 */, a: S, b: S, reasons: {title, text, quotes: string[], counts: string[] /* 表れている rows の of */}[] /* 効いた順 */, rows: {of, a, b, unit: "min"|"times", share? /* 理由に挙がった量のうち、負担の差を占めた割合 */}[], asked: {model, provider, calls, cost_usd, votes: {a, b, same}}|null /* 聞いていない */ },  // 手間と疲れ。S は analysis.json の burden と同じ形。人の時間が記録に無ければ無い
  frictions: {
    status: "resolved"|"reduced"|"unclear"|"increased"|"new"|"scene_gone"|"scene_new"|"unchecked",
    scene_gone?: {a, b, p, note},
    scene_new?: {a, b, p, note},
    a?, b?,                               // その側の評価役の一覧にあったまとまり {id,title,k,n,rate,cause,severity}。無ければ挙がっていない
    counts?: { a: C, b: C },              // 見直しで数えた回。C = {trials, k /* 起きた */, reached /* 場面まで進んだ */, not_reached, unknown}
    rate_change,                          // B − A（counts があれば k/reached、無ければ一覧の rate）
    p?, more_runs?: number|null,          // more_runs: 言い切るまでに片方あたりあと何回（null = 100 回ずつでも見込めない）
    match? {by: "rule"|"llm"|"title", key?, reason}, cause_key?, a_members?: string[], b_members?: string[]
  }[],
  match { method: "cause"|"llm"|"title", model?, provider?, cost_usd, decisions?: {a,b,by,key?,reason}[], groups?: { a: {[代表 id]: id[]}, b: {…} } },
  recheck: {model, provider, calls, cost_usd, unknown} | null     // null = 見直していない（--match title / cause）
}
```

- 判定の考え方は [`architecture.md`](architecture.md) の「比べ方」。
- 照合または見直しの呼び出しに失敗した場合は比較を中止する。答えの欠けだけなら、その課題を不明として扱う。
- `recheck.json`（見直したときだけ）: 課題の key と題、A・B の試行ごとの `{trial, results: {key, result: "occurred"|"not_occurred"|"not_reached"|"unknown", differs? /* 題のうち、その記録で本当でない所 */, facts, reason}[], llm}`。
- `metrics`: `completion_rate`（大きいほど良い）・`completion_min_median`・`app_error_rate`・`outside_target_rate`・`retries_total`・`burden`（手間と疲れの合計。分。判定は数の大小ではなく `burden.verdict` で、`p` は無い）（小さいほど良い）。
- `scene_new` は A が未到達で B で発生し、未到達を含めると差がある場合。以前からあった問題かもしれないので、単独では入れ替え前の確認を促す。差が言えない場合も確認候補に出す。逆向きの `scene_gone` は B が未到達で、解消とは断定しない。
- それぞれ同名の項目の `a` と `b` は不明を除き未到達を含む分母、`p` はその検定の値、`note` は確認の理由。通常の発生割合は到達した回だけで計算する。
- `frictions`: 見直す比較（`--match llm`）では、A と B のまとまりは全部 LLM に確かめ、同じ課題だけを組にする。原因の鍵（`cause_key`）は粗いので、鍵だけではまとめない。これは同じ課題を 2 回見直さないためで、解消・新規はここでは決めない。
- AI を使わない比較（`--match cause`）では、原因の規則で組にし、片側の中で `cause_key` が同じまとまり（fallback を除く）は 1 行にまとめる（`match.groups`・`a_members` / `b_members`）。そのとき `a` / `b` の `k`・`rate` は、まとめたまとまりの試行の和集合で数え直したもの。`id`・`title` は代表（最初）のまとまりのもの。
- 同じ Run どうしは比べない（Run の中のばらつきは `k/N` で見る）。
- 分岐の Run（§8）どうしも、ふつうの Run と同じに比べられる（`--runs N` を付けて `trial-NN/` を持たせる）。比べる 2 つが同じ Checkpoint の子なら、分岐の時刻より前は同一なので、差は分岐の後の世界と Actor の動きだけに出る。

## 8. Checkpoint と分岐（Phase 2b）

「Checkpoint = ある時刻の世界の状態 = ただの新しい初期状態」。World・Scenario の定義には何も足さない。分岐は **Run の指定**（`worldsim run --from <checkpoint> [--scenario ...]`）で、`World@t` を初期状態にして、Scenario の t 以降の Event を流す。

### 8.1 取る・分岐する

| 操作 | 書き方 |
|---|---|
| 時刻で取る | `worldsim run ... --checkpoint-at 09:30`（仮想時刻。複数可） |
| Event で取る | `--checkpoint-on <event-id>[:before\|:after]` = その Event が起きた直後（`:after`、既定）／直前（`:before`）。複数可 |
| 取ったら止める | `--checkpoint-stop`（指定した Checkpoint を全部取ったら `stop_reason: checkpoint_done`） |
| 分岐 | `worldsim run --from <run>/<trial>/checkpoints/<id> [--scenario <別の Scenario>] --out runs/<id> [--runs N]`。`--scenario` を省くと取った Run と同じ Scenario。World は Checkpoint の中の `resolved_world.json` |

取る場所は、仮想時計が進む前の「世界が静止している瞬間」（手の途中の Actor も、発火の最中の Event も無い）だけ。任意の時刻への巻き戻しはしない。

分岐で流す Event（`run_meta.branch` に記録）: 分岐の時刻**以降**の時刻つき Event のうち、親の Run で未発火のもの（`events_added`）と、条件で起きる Event（親で未発火のもの）。親で発火済み（`already_fired_in_parent`）と分岐の時刻より前（`before_branch_time`）は流さない（`events_skipped`）。

### 8.2 `checkpoints/<id>/`（Run の `--out` の下、試行なら `trial-NN/` の下）

`<id>` は `t-0930`（時刻）・`ev-<event-id>-after` / `ev-<event-id>-before`（Event）。

| ファイル | 中身 |
|---|---|
| `manifest.json` | 下の `CheckpointManifest` |
| `state.json` | Actor の記憶（履歴・読んだメール・メモ・待ちの状態。Phase 2c の `readMemory`＝読んだものの控えと `engaged`＝受動 Actor が対応の最中、は空・false のとき出さない）・Actor 間の発言・Run 開始時の共有フォルダーの一覧・ブラウザーの状態（Playwright の `storageState` と開いていた URL）・親の通算（LLM の回数・費用・手数） |
| `secret.json` | `{tokens: {サービス id: トークン}}`。分岐の世界でも同じトークンを使うため（メールの URL・Cookie を有効に保つ）。**伏せていない** |
| `resolved_world.json` / `scenario.json` | 取った Run の World（解決済み）と Scenario（`--from` で World を指定しなくてよい） |
| `volumes/<name>.tar.gz` | 名前付きボリュームごとの tar.gz: `<サービス id>-<名前>`（アプリのデータ。例 `pleiad-data`・`tracker-dbdata`）・`mailpit-data`（メール）・`shared`（共有フォルダー）・`home-<ws>`（各 Workstation のホーム。ブラウザーのプロファイルを含む） |

```ts
CheckpointManifest {
  schema: 2, id,
  trigger: {kind: "at", at, at_ms} | {kind: "event", event_id, when: "before"|"after"},
  parent: {run_id, trial, dir, world, scenario},
  virtual_t_ms, virtual_t, taken_at,
  engine: { now, actors: {id: {next_at, idle, interruptible}}, events: {id, at}[] /* 未発火 */, actor_order: string[] /* 同時刻に動く順 */ },
  fired_events: string[], pending_events: string[],
  images: {apps: {コンテナ: イメージ}, workstation, desktop},
  app_versions: {サービス id: 版}, // 始めの版でないアプリだけ。戻すときはこの版で立てる
  volumes: {name: {file, bytes, raw_kb, sha256}},
  observed: {                              // 取った時点の世界を、別の経路（読み取り専用）で観測したもの
    shared: {path, size, sha256}[],
    volumes: {name: {files, sha256}},      // ボリュームの全ファイル（パスと中身）をまとめたもの。どのアプリでも同じ
    mail_count,
  },
  actor_digests: {id: {sha256, steps, history, notes}},
  timings: {state_ms, frozen_ms /* コンテナを pause していた時間 */, volumes_ms, observe_ms, total_ms},
  sizes: {volumes_bytes, state_bytes, total_bytes},
}
```

取り方（一貫性）: 全コンテナを `docker pause` → 各ボリュームを tar.gz にする（ボリュームは `:ro`）→ 読み取り専用の観測 → `unpause`。DB は止めた状態で WAL ごと取る（SQLite はファイルの写しで足りる）。`run_meta.checkpoints[]` に `{id, trigger, virtual_t, dir, sizes, timings, mail_count, fired_events, pending_events}` の要約を残す。要約の `fired_events` / `pending_events` は、Checkpoint の目録（`manifest.json`）と同じく id の配列（`string[]`）。Phase 2b・2c の実データには、`fired_events` だけ件数（数）で書かれたものがある（`pending_events` は id の配列）。読む側は、数・id の配列のどちらの形も読めるようにする。

### 8.3 分岐の記録（`run_meta.branch` / `run_started.branch`）

```ts
branch {
  parent_run_id, parent_trial, parent_scenario,
  checkpoint_id, checkpoint_dir, virtual_t_ms, virtual_t,    // 分岐の時刻
  scenario,                  // この Run の Scenario
  same_scenario: boolean,
  events_added: string[], events_skipped: {id, reason: "already_fired_in_parent"|"before_branch_time"}[],
  restore?: {volumes_ms, observe_ms, bytes, prepare_ms, ok, checked, failed},   // run_meta の方だけ
}
```

`parent_run_id` は Runs 一覧に出る親 Run の id（例 `cp-a`）で、試行ごとの内部名（例 `cp-a-t01`）の suffix は付けない。試行は `parent_trial` で指す。Phase 2b・2c の実データには trial 付きの内部名が入ったものがあるので、Studio は読むときに suffix を外して親子に並べる。`CheckpointManifest.parent` も同じ。

分岐の Run の仮想時刻は分岐の時刻から始まり、LLM の回数・費用・手数は 0 から数え直す（親の通算は `state.json` の `parent_counters`）。

### 8.4 `restore_check.json`（分岐の Run）

`{ok, checked, failed, live_check_ms, restore: {volumes_ms, observe_ms, bytes, prepare_ms}, checks: {name, ok, detail}[]}`。次を突き合わせる（1 つでも違えば `ok: false` で、`branch_restored` の事実にも出る）:

- tar.gz の sha256（ボリュームごと）
- 戻した直後（起動の前）のボリュームを読み取り専用で観測し直した値と、manifest の `observed`: 共有フォルダーのファイル（パスと sha256）・メールの件数・ボリュームごとのファイルの中身。アプリのイメージ（コンテナごと）も取った時と同じか
- 起動後: アプリのトークンが元のまま・Mailpit の API が返すメールの件数・Workstation から見た共有フォルダー・Actor の記憶と状態（ダイジェスト）・仮想時計・Actor ごとの次に動ける時刻と待ちの種類・ブラウザーが開いていたページを開き直せたこと

メールの通知（`mail_received`）は Mailpit の中身から導くので、「Event の直後」の Checkpoint から分岐すると、その Event のメールの `mail_received` が分岐の側でもう一度出る（親では Checkpoint の後に出たもの）。

## 9. World・Scenario の入力の追加（Phase 2c）

成果物ではなく入力（`worlds/*.yaml`・`scenarios/*.yaml`）の形の追加。`resolved_world.json` / `scenario.json` に、そのまま残る。

**Actor の `behavior`**（World。省くと `active`）:

| 値 | 動き |
|---|---|
| `active` | 自分から動き続ける（Phase 1 までと同じ） |
| `reactive` | メールか、自分あて・全員あての声かけ（`say`）が届くまで何もしない（LLM を呼ばない）。ほかの人あての声では、名前が出たときだけ起きる。届いたら起きて（`actor_woke`）、対応が済んだら `finish` で寝る。`wait` を選ぶと、その時刻にも起きて続きを見るが、また待つだけなら寝る。依頼の出し手・承認者のように、返事をするだけの人に使う。対象のアプリ（Pleiad）の使い方の答え・ヒントは書かない（`initial_knowledge` には、その人の立場と、頼んだ内容・伝えたことだけ） |

**`mail_exists` の条件**（`stop.when` と `events[].when`）。`from` / `to` は完全一致（大文字小文字は無視。`to` は cc も見る）、`subject` は部分一致。足したもの:

| キー | 意味 |
|---|---|
| `body_contains: [語, ...]` | 本文に全部の語が入っている（大文字小文字は無視） |
| `body_mentions_file: {dir, new_only?}` | 本文が、`dir` の中のファイルの名前（拡張子つき・なし。3 字以上）に触れている。`new_only: true` なら、Run の途中で作られたファイルだけ |
| `after: <メールのパターン>` | このメールが、`after` に合うメールより後に送られたものであること（送られた順は Mailpit が受けた時刻） |

例（`scenarios/first_task.yaml`）: 「佐藤さん→田中さんの確認メールの後に、田中さん→部長が、共有フォルダーで作られた下書きに触れて報告した」で終わる。確認の前の報告や、下書きに触れない問い合わせでは終わらない。

```yaml
stop:
  when:
    all:
      - new_files: { dir: /mnt/shared, min: 1 }
      - mail_exists:
          from: tanaka@example.test
          to: suzuki@example.test
          body_mentions_file: { dir: /mnt/shared, new_only: true }
          after: { from: sato@example.test, to: tanaka@example.test }
```

終わった Run に、あとから今の条件を当て直すには `scripts/reeval-stop.mjs`（メールの控えは `facts.jsonl` の `mail_sent` と `actors.jsonl` の `send_mail` の本文から作る）。

Phase 3f から: メールの本文は、試行の `mails.json`（Run の終わりに Mailpit から写したもの）から `mail_sent.mail_id` で取る。`mails.json` が無い古い記録だけ、同じ Actor・同じ step の `send_mail` の本文を使う（送った中身そのもので、考え・自己申告は見ない）。発言は `facts.jsonl` の `say` から作る（§11）。

## 10. World・Scenario の入力の追加（Phase 3c）

**Service の `kind: app`**（World）: Docker で動く Web アプリ。書き方は [`architecture.md` §5](architecture.md)。キーは `description`・`dir`・`compose`・`vars`・`containers`・`web`・`setup`・`permissions`・`versions`。`kind: pleiad` には `versions: {名前: {ref?, env?}}` を足した。

`resolved_world.json` の `resolved.apps` に、サービス id ごとの立てる形（画面のコンテナとポート・コンテナ・準備・権限・版。パスは絶対、git の版は commit に固定）が残る。メール本文の `{{service.<id>.url}}` はどのアプリにも使える（`http://<id>:<port><path>`）。

コンテナの実行環境の World には、アプリ（`app` か `pleiad`）と `mailpit`・`shared_folder` が要る。

`app_version`・`permission_change` の `event_fired` には、`service`・`from`・`to`・`ms`（版の入れ替え）、`actor`・`grant`・`revoke`（権限）と、流した手 `steps[] {step, ok, detail}` が入る。失敗は `ok: false` と `error`（世界は続く）。

## 11. Scenario の条件の追加: `message_exists`（Phase 3f）

成果物ではなく入力（`scenarios/*.yaml`）の形の追加。`scenario.json` に、そのまま残る。

**伝達** = 世界の中で実際に起きた「X から Y へ、〜という中身を伝えた」こと。手段はメールか、その場の発言（`facts.jsonl` の `say`）。条件は facts と世界の中身（Mailpit のメール）からだけ当てる。`actors.jsonl`（考え・自己申告）は見ない。

`message_exists` のキーは `mail_exists`（§9）と同じものに、次を足したもの:

| キー | 意味 |
|---|---|
| `via: mail \| say` | 手段を絞る。省くと、メールでも発言でもよい |
| `after: <伝達のパターン>` | この伝達が、`after` に合う伝達より後に起きたこと。`after` の中にも `after` を書ける（依頼 → 返事 → 報告） |

発言への読み替え:

| キー | メール | 発言（`say`） |
|---|---|---|
| `from` | 差出人 | 話した人（Actor の Workstation のアドレスに読み替える） |
| `to` | 宛先か cc | 声が届いた人（`heard_by`）のどれか。`heard_by` が空（独り言）は、どの `to` にも合わない |
| `subject` | 件名の部分一致 | 発言には件名が無いので合わない（`via: say` に `subject` を書くと検証で落ちる） |
| `body_contains` / `body_mentions_file` | 本文 | 発言の言葉 |

- 前後は `facts.jsonl` の並び順で比べる（メールは `mail_sent.mail_id` で Mailpit のメールと結ぶ）。
- `mail_exists` は今までどおり書ける。`message_exists` の `via: mail`（`after` も `via: mail`）と同じに読む。
- `via: say` の `from` / `to` は、World の中の人のアドレスでなければ検証で落ちる（外の送り手は話さない）。

例（`scenarios/first_task.yaml`）: 田中さんが新しい下書きに触れて佐藤さんに確認を頼み → 佐藤さんが田中さんに返し → その後に田中さんが新しい下書きに触れて部長に報告する。メールでも、隣の席で声をかけても数える。

```yaml
stop:
  when:
    all:
      - new_files: { dir: /mnt/shared, min: 1 }
      - message_exists:
          from: tanaka@example.test
          to: suzuki@example.test
          body_mentions_file: { dir: /mnt/shared, new_only: true }
          after:
            from: sato@example.test
            to: tanaka@example.test
            after:
              from: tanaka@example.test
              to: sato@example.test
              body_mentions_file: { dir: /mnt/shared, new_only: true }
```

限界: 条件は「誰から誰へ・どの順で・何に触れて」を見るだけで、返事が承認か差し戻しかは見ない（`mail_exists` でも同じ）。3 人以上に声が届く場では、発言は届いた全員への伝達として数える。

**`scripts/reeval-stop.mjs` の `--json`**（Phase 3f で形を変えた。調べるための出力）:

| キー | 意味 |
|---|---|
| `run` / `scenario` | 当てた Run のフォルダーと Scenario のファイル |
| `satisfied` / `n` | 条件を満たした試行の数 / 試行の数 |
| `trials[].trial` / `stop_reason` | 試行のフォルダー名 / 記録の終わり方（`run_meta.json`） |
| `trials[].satisfied` | この試行が条件を満たすか |
| `trials[].witness[]` | 満たした伝達の連なり（`after` の古い順）。要素は `{fact, t, via, from, to, subject?, text}`（`fact` は facts の id、`text` は本文・言葉の先頭 400 字） |
| `trials[].draft_files` | 共有フォルダーで新しく作られたファイルの名前 |

## 12. 目標・話しかける相手・途中の変化

- Scenario の `goals`: `[{name, when}]`。`when` は `stop.when` と同じ条件。名前は Scenario の中で重ならない。達したら `goal_reached` を 1 回だけ記録する。終わりの条件（`stop.when`）を満たしたかとは別の数字になる。
- 条件 `app_event`: `{name, actor?, data?, min?}`。`app_event` の事実のうち、名前（と書いてあれば人・`data` の各項目）が一致するものが `min` 回（省くと 1）以上。`all` / `any` の中にも書ける。
- 人物の手 `say`: `{type: "say", to?, text}`。`to` は話しかける相手の名前（声は、届く範囲の全員に聞こえる。届く範囲は変わらない）。
- 途中の変化の出来事（`events[].action.kind`）。見本は `scenarios/busy_morning.yaml`。`absence`・`return`・`request_burst`・`rule_change` は中核が起こす。`app_version`・`permission_change` はコンテナの環境が起こす（§10。起こせない実行環境では、始める前に誤りになる）。

| `kind` | 項目 | 起こること |
|---|---|---|
| `absence` | `actor`, `auto_reply?` | その人は動かず、メールも声も読まない（手の途中なら、その手が終わってから）。`auto_reply` があれば、欠勤中に届いたメールの差出人へ 1 人につき 1 回返す（件名は「自動返信: 」＋元の件名） |
| `return` | `actor` | 溜まったメールから動き出す |
| `request_burst` | `from`, `from_name?`, `to[]`, `requests[] {subject, body}` | 同じ時刻に、依頼が 1 件ずつのメールで届く |
| `rule_change` | `notice? {from, from_name?, to[], subject, body}`, `files[] {workstation, path, content}`（どちらかは要る） | ファイルを差し替えてから、お知らせのメールを届ける |
| `app_version` | `service`, `ref` | アプリを別の版に入れ替える。データは残る（§10） |
| `permission_change` | `actor`, `service?`, `grant[]`, `revoke[]`（どちらかは 1 つ以上） | World のアプリに書いた手を流して、権限を与える・外す（§10） |

- 自動返信は、条件（`mail_exists` / `message_exists`）の伝達に数えない。件名の条件に「自動返信」と書いたときだけ数える。

## 13. 直しへの受け渡し（`handoff/` と確かめ直し）

`worldsim handoff <run>` は、課題（`simulation_artifact` を除くまとまり）ごとに `<run>/handoff/<id>/` を作り、一覧を `handoff/index.md` に書く。

```
handoff/<id>/
  handoff.md          人も AI も読む本文（次にすること・直ったと言える条件・事実・AI の読み取り・確かでないこと）
  handoff.json        同じ中身の Handoff（src/core/handoff.ts）
  screenshots/        根拠の画面の写真
  <id>.spec.ts        採用した自動テストの写し（あれば）
  verify.json         直近の確かめ直しの結果（VerifyResult）
```

- 記録の事実（`records`・`blocked`）と、評価役の読み取り（`readings`、推測を含む。原因の見立て `root_cause` と、評価役の案 `suggested_fix` もここだけに置く。案は指示ではない）を分ける。`kind` は `work_process` の課題なら `work`（決まり・手順書・役割の見直しの材料として、人どうしのやり取りを持つ）、ほかは `app`。
- 入れないもの: メールの本文・受信箱の中身・人物の考えとメモ・AI の代役の返事。全体にトークンの伏せ（`maskSecrets`）をかける。事実は種類ごとに決めた項目だけを写し、知らない種類は種類の名前だけにする。
- `worldsim verify <run>/handoff/<id> --app <id>=<直した版>`: (1) 採用した自動テストを直した版のまっさらな世界で走らせる（失敗したら、ここで「直っていない」）。(2) `--test-only` でなければ、同じ世界・シナリオを直した版で N 回流し直して評価し、直す前の run と比べる。`--app` の値は、直したソースのフォルダー（画面のコンテナをそこから作り直す）・git の版（その版の置き場から作る。`pleiad` はこれか版の名前）・World の `services.<id>.versions` の名前のどれか。`--env <id>:K=V` は画面のコンテナに環境変数を足す。決まりや手順書の直しは `--world`・`--scenario` で指す。
- `verify` は対象の課題を `compare --target <id>` と同じ基準で単独判定する。自動テストがない場合は比較の判定に従う。
- 修正前に失敗した自動テストが修正後に通った場合、流し直しで該当場面に 1 回以上進み再発がなければ「直った」、再発があれば「残っている」、到達を確認できなければ「言えない」。終了コードは「直った」と `--test-only` の「テストは通った」が 0、それ以外の判定は 1。

## 14. 迷う所（`doubts.json`・`doubts.md`）

`worldsim doubts <決まりの文書…>` が書く。考え方は [`architecture.md`](architecture.md) の「決まりの文書から、人が迷う所を探す」。`doubts.md` は同じ中身を人が読む形にしたもの。

```ts
DoubtReport {
  rules: {                                // 迷いそうな順。文書の全部の文
    rank, id, heading, text,              // heading は上の見出しから順に " > " でつなぐ。文書が 2 つ以上なら文書の名前から始まる
    path, line,                           // 文書の名前と、文が始まる行
    source,                               // 元の文書でこの文が受け持つ部分（見出し・空行も含む）
    score, look, scene,                   // 0〜1。score は look（見比べ）と scene（場面）の平均
    cases: {facts, question}[],           // この文が迷いの元になった場面
    doubt?: {                             // 上位（--top）だけ。null は、聞き直しても使える返事が無かったもの
      quote, why, split: {facts, reading_a, reading_b},
      settled_by: string[],               // 答えが書いてありそうな、ほかの文の id
      ask_whom, ask_what
    } | null
  }[],
  llm: { raters: string[], writer, calls, cost_usd }
}
```

## 15. 資料から作った職場（`.worldsim/intake/<名前>/`）

| ファイル | 中身 |
|---|---|
| `progress.json` | 進み具合: `state(ready/running/stopped/failed/done), stage(read/build), total, read[], reading[], folder, to, chars, pictures?(これから AI に写させる画像の枚数), started, updated, pid, studio?(Studio が起こした), adding?[](もうある職場に 1 日を足している間だけ、足す仕事の id。止まっても失敗しても `state` は足す前に戻る), days?{made, total}(組み立てた 1 日の数), error?{code, message}`。落ちた処理は `running` のまま残るので、`readIntake`（`src/intake-store.ts`）で読む |
| `sources/<id>.txt` | 文字にした原文の控え |
| `sources/<id>.json` | 文字と元の場所の対応: `[{from(何文字目から), at(「3 ページ」など), line?(場所の中の行も出す)}]`。Markdown・テキスト・CSV には無く、場所は頭から数えた行になる |
| `copies.jsonl` | AI が写した画像の文字の控え: `sha256, model, ref(資料の中のどの画像か), text`。同じ画像は写し直さない |
| `sources.jsonl` | 資料 1 件ずつ: `id, title, type(file/mail/chat/event/ticket/url), at, got_by, about(own/other), use(inside/outside), date, sha256(読んだ中身の印), chars, pictures?(まだ写していない画像の枚数), fixed?[](人が決めた欄), unread?{code, message}(読めなかった理由)`。`id` は、資料を足しても変わらない |
| `reads.jsonl` | 読み終えた資料の控え（`sha256` とモデルが同じなら、読み直さない） |
| `claims.jsonl` | 言えること 1 件ずつ: `id(s2.5 は資料 s2 の 5 件目・u1 は不明・p1 は人が足した物), kind(person/role/task/message/document/rule/time/place/trouble), text, status(fact/guess/unknown), from[{source, at, quote}], why?, by(ai/person), was?(人が直す前の文)`。`fact` は引用を 1 つ以上持つ |
| `names.json` | 実在の名前 → 架空の名前。Studio は、職場の人の横に元の名前を並べるときだけ読む（`readOriginals`）。World・Scenario・Run の記録・AI へ送る文・書き出しには入れない |
| `jobs.jsonl` | 資料にある仕事の全部を、動かす順に 1 件ずつ: `id, name, who[], claims[](言えることの id), counts{people, rules, times, messages}(並べた理由), day(入っている 1 日。null はまだ動かしていない), cannot?(動かせなかった理由), later?(入れようとした日の曜日・日付に合わず、ほかの 1 日に回した理由), checked?` |
| `sorted.jsonl` | 言えること → 仕事: `id, text, jobs[]`（空は、どの仕事にも限らないこと）。続きから始めるときに使う |
| `world.yaml`・`scenario.yaml`・`scenario-2.yaml`… | 作った職場と、1 つ目・2 つ目からの 1 日。`worldsim run` にそのまま渡せる。資料に合わせた 1 日は、Scenario の `date` に入る |
| `basis.json` | World・Scenario の項目（例 `events[0].at`、`date`。2 つ目の 1 日は `day2.events[0].at`）→ `{text, status, from[], why?, by, edited?(人が中身を直した時刻。「合っている」としただけなら無い)}` |
| `paper.json` | 課題の一覧に渡す物: 資料の困りごと `troubles`・取り込みの名前 `name`・推測で置いた連絡と書類と人の仕事 `guesses`（`path` は `basis.json` の項目）・動かせない範囲 `cannot`・仕事の一覧 `jobs[] {id, name, day, who?[](関わる人・役割), cannot?, later?}`（名前は架空）・1 日ごとの作った時刻 `made?[]`。Run のフォルダーには `intake.json` として写し、評価が終わった後に、見つけた課題との対応 `matches` を足す |
| `sent.jsonl` | AI に送った記録: `at, to, what, sources[], chars, pictures?` |

**`sources/`・`sources.jsonl`・`reads.jsonl`・`claims.jsonl`・`names.json`・`sorted.jsonl`・`sent.jsonl` には実在の名前が入りうる。共有・commit しない。** Run のフォルダーの記録は架空の名前だが、仕事の中身から職場が分かりうるので、同じに扱う。
