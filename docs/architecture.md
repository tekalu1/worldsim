# WorldSim — 構成と使い方

World（職場）に LLM の Actor を置き、Scenario どおりに業務をさせて、対象アプリ（今回は Pleiad）の摩擦を観測する。
Phase 0 は「Run（N=1）+ 規則だけの Analyze」までの最小の垂直スライス。Phase 1 で Run×N（並列）・後付けの Judge と再現率 k/N・摩擦の spec の自動生成と実行・Compare・MCP サーバーを足した。
成果物のファイルの形は [`artifact-schema.md`](artifact-schema.md)。

## 1. モデルとコードの対応

| 仕様の概念 | 置き場所 | 中身 |
|---|---|---|
| World | `worlds/*.yaml` → `src/core/schema.ts`・`src/core/validate.ts`（形と検証）/ `src/load.ts`（YAML の読み込みと解決） | Infrastructure（Services・Workstations）+ Actors + Topology（Locations） + 仕事にかかる時間（任意の `work_time`）+ 人の速さの上書き（任意の `pace`） |
| Scenario | `scenarios/*.yaml` | Events（deploy / external / state_change。時刻 `at` か条件 `when` で発火）+ 目標（`goals`。名前つきの条件）+ StopCondition + `limits` |
| Run(World, Scenario) | `src/core/run.ts`（1 試行の繰り返し）/ `src/run.ts`（コンテナとディスクの組み立て）/ `src/trials.ts`（×N） | 実行環境を立てる → 離散イベントループ → 証跡を取り出す → 片付ける → 試行の Analyze。×N は試行ごとに別の Compose の世界（`worldsim-<run_id>-tNN`）で並列に走らせ、`summary.json` を書く。いくつかの 1 日を動かして続けて分析するところ（`src/run-days.ts`）は、`run`・`intake`・Studio が同じ物を使い、進みを `progress.json`（`src/run-progress.ts`）に残す |
| Analyze(Run) | `src/core/analyze.ts`（試行の規則）/ `src/core/judge.ts`（Judge・まとまり）/ `src/core/issues.ts`（出す課題の組み立て）/ `src/core/run-analysis.ts`（Run の集計）/ `src/specs.ts`（自動テスト） | 試行ごとの `metrics.json` → Judge（facts の id を根拠に摩擦を判定）→ 試行をまたいでまとめて k/N → 再現率の高い摩擦から、直ったら成功する自動テストを作り、直す前の版で失敗することを確かめる → `analysis.json`・`digest.md` |
| Compare(RunA, RunB) | `src/core/compare.ts`・`recheck.ts`・`verdict.ts` | 課題ごとに両方の全部の試行を見直し、直った・減った・差があるとは言えない・増えた・新しく起きた、を回数で判定する。目標の達成と数（時間・エラー率・逸脱率・やり直し）も同じ考え方で。下の「比べ方」 |
| 決まりの文書から、迷う所を探す（World は要らない） | `src/core/doubts.ts`（点・順位・理由）/ `src/core/rules-text.ts`（文書を文に分ける）/ `src/doubts.ts`（ファイルと AI の組み立て） | 下の「決まりの文書から、人が迷う所を探す」 |
| 資料のフォルダーから、World と Scenario を作る | `src/core/intake.ts`（事実か推測か・根拠・名前・漏れの検査）/ `src/core/intake-ask.ts`（AI に聞くこと）/ `src/core/intake-jobs.ts`（仕事の順番・長い書類の分け方・1 日に渡す物）/ `src/intake.ts`（読む・組み立てる）/ `src/intake-store.ts`（置き場・途中の状態・人の直し）/ `src/read-text.ts`（文字にする所） | 下の「資料から職場を作る（`intake`）」 |
| 直しへの受け渡し | `src/core/handoff.ts`（包みの中身と判定）/ `src/handoff.ts`（書き出し）/ `src/verify.ts`（確かめ直し） | 課題ごとの包み（`handoff/`）を作り、直した版で自動テストと流し直し・比較を行って「直ったか」を返す（[`artifact-schema.md`](artifact-schema.md) §13） |
| AI の代役 | `src/standin.ts` | World の `ai_stand_in` で宣言。`.cache/` の Pleiad の写しの fake バックエンドに、名前の表示と返事の出どころだけを当てる（元のリポジトリは触らない）。返事は中継（下の §2.1）で LLM が作る |
| MCP | `src/mcp.ts` | `worldsim mcp`（stdio）。道具 `run` / `analyze` / `handoff` / `verify` / `compare` / `list` |
| Actor | `src/core/actor.ts` / `prompt.ts` / `actions.ts` | 観察 → LLM が JSON で 1 手選ぶ → 実行環境の端末の口が実行 → 記録 → 時計を進める |
| Driver | `workstation/agent.mjs`（Workstation の中）/ `src/infra/rpc.ts`（ホスト側） | Browser（Playwright）・File・Mail。`say`（発話）は中核が同室の Actor に届け、話しかけた相手（`to`）を記録する |
| LLM | `src/core/llm.ts`（口）/ `src/llm/`（実装。選ぶのは `createProvider`） | `api`（Claude API を直接）・`cli`（Claude Code CLI の headless）・`scripted`（台本） |

仕様どおり **Rules 層・Preconditions 層は作っていない**。硬い制約は Docker / OS / アプリの現実に、業務上の決まりは世界の中の情報（メール・共有フォルダーの手順書）に置く。
Actor の prompt・World の YAML・手順書には、起きてほしい摩擦や逃げ道を書かない。「テストだ」「シミュレーションだ」とも伝えない（`test/load.test.ts` が答え合わせの摩擦の語を禁じている）。

## 境目（中核と周り）

WorldSim は、ほかのアプリの中の機能としても組み込めるように、`src/core/`（中核）と周りを分けている。中核は、特定のアプリ・実行環境・AI の提供元を知らず、ファイルも読み書きしない。周りは口の実装で、CLI・Studio・MCP はその上に載る。

| 口 | 定義 | 周りの実装 |
|---|---|---|
| 実行環境（立てる・人の操作を実行して起きた事実を返す・出来事を起こす・条件の判定に要る中身を答える・控えを取る・片付ける） | `core/environment.ts` の `Environment`・`WorkstationPort` | `src/infra/docker-env.ts`（コンテナ）/ `core/memory-env.ts`（メモリの上。試験と組み込みの土台） |
| AI | `core/llm.ts` の `LlmProvider` | `src/llm/`（提供元を選ぶのは `src/llm/index.ts` の `createProvider` だけ） |
| 記録の置き場（書く・読む。同期） | `core/store.ts` の `RecordStore` | `src/store-fs.ts`（ディスク）/ `core/store.ts` の `MemoryStore` |
| 世界の部品（サービスの種類・イベントの種類） | `core/parts.ts` の `WorldParts` | `src/parts/`（`pleiad`・`mailpit`・`app`・`shared_folder`・`pleiad_config`。足すときは `parts/index.ts` に 1 行） |

- 中核の schema は、サービスとイベントの `kind` だけを持ち、中身の検証は登録された定義に渡す。対象アプリの説明（評価役に渡す文）と、摩擦の原因の鍵の規則も、その定義が持つ。
- 中核が起こすイベントは、`mail`・`file` と、途中の変化のうち `absence`・`return`・`request_burst`・`rule_change`（`core/changes.ts`）。メールを届ける口とファイルを書く口だけで起こせるので、どの実行環境でも同じに動く。`app_version`・`permission_change` は形だけがあり、起こすのは実行環境。`eventKinds` に無い種類を使う Scenario は、始める前に誤りになる。コンテナの環境が起こせるのは、`pleiad_config`・`app_version`・`permission_change`。
- 欠勤した人は、エンジンが止める（予定を持たず、起こされても動かない）。手の途中なら、その手が終わる時刻からいなくなる。欠勤の状態（いなくなる時刻・待っているメール・自動返信を済ませた相手）は Actor の状態の一部で、Checkpoint に残る。声は届かず、同じ部屋の人の観察には席に誰もいないことが出る。
- 費用の上限の数え方は中核（`core/budget.ts`）。AI の口をそれで包むのは周り（`src/run.ts`・`src/run-analysis.ts`・`src/specs.ts`）で、中核の実行（`core/run.ts`）は上限に達したら止まる。
- `test/boundary.test.ts` が、中核が外側を読み込むことと、中核に製品の名前（Docker・Claude・Pleiad・Mailpit・Playwright）が入ることを落とす。
- 記録には形の版（`run_meta.record_version`）がある。版の合わない古い記録は、読めないと分かる誤りになる。

### 組み込みの口（`src/index.ts`）

別の Node のアプリから呼ぶ入口は `src/index.ts` の 1 つだけ（`package.json` の `exports`）。実装は `src/embed/`。以下は見積もりの送信を試す例。画面まで作った経費の例は [examples/expense](../examples/expense) にある。

```js
import { office, simulate, scripted } from "worldsim"; // 本物の AI は claudeApi({ apiKey })

const result = await simulate({
  world: office({ name: "受付", people: [{ id: "sato", name: "佐藤", role: "担当", goal: "見積もりを 1 件送る" }] }),
  scenario: {
    name: "見積もり", start: "09:00", stop: { at: "10:00" },
    goals: [{ name: "見積もりを送れた", when: { app_event: { name: "sent" } } }],
  },
  // アプリの操作を、人物の手にする。試行ごとに呼ばれるので、状態はこの中に持つ
  app: () => ({
    actions: [{
      name: "send_quote",
      description: "見積もりを送る",
      params: { amount: { type: "number", description: "金額（円）" } },
      run: ({ amount }) =>
        amount <= 100_000
          ? { message: "送りました", events: [{ name: "sent" }] }
          : { ok: false, message: "10 万円を超える見積もりは、承認が無いと送れません" },
    }],
  }),
  model: scripted({ sato: [{ thought: "送る", action: { type: "send_quote", amount: 80_000 } }, { thought: "", action: { type: "finish" } }] }),
  judge: false, // 本物の AI なら省くと、評価役が困りごと（result.issues）を挙げる
});
console.log(result.goals); // [ { name: '見積もりを送れた', reached: 1, trials: 1, rate: 1 } ]
```

| 出すもの | 中身 |
|---|---|
| `simulate(o)` | メモリの上の世界を `trials` 回流し（同時には最大 4）、評価役で調べて `SimulationResult` を返す。`app`（試行ごとに呼ぶ）・`files`（初めからあるファイル）・`model`・`judge`・`limits`・`signal`・`onProgress` |
| `compare(before, after, o?)` | 2 つの結果の `files` から、目標と困りごとが良くなったか・悪くなったか・まだ分からないかを出す。判定は CLI の `compare` と同じ（下の「比べ方」）。`model` を渡すと困りごとを全部の試行で見直し、省くと見直さない。結果を JSON で保存しておけば、後からでも比べられる |
| `office(o)` | 1 つの部屋に何人かがいる世界を短く書く。メールは `<id>@example.test`。World は `worlds/*.yaml` と同じ形でも渡せる |
| `claudeApi(o)` / `scripted(scripts)` / `Model` | 用意した AI の口（Claude API・台本）と、呼ぶ側が自分で作るときの形（`complete(request) → {text, costUsd?}`） |

- 手（`CustomAction`、`core/actions.ts`）: 名前・説明・引数の形（`string` / `number` / `boolean`）・`run`・かかる仮想の秒数（既定 30）・使える人（`people`）。人物の手の一覧に足される。`run` の `events` は facts の `app_event` になり、条件の `app_event` で目標や終わりの条件にできる。`{ok: false}` はアプリが断った（`APP_REJECTED`）、投げた誤りは `APP_ERROR` として、その 1 手の失敗になる。保存した変更はイベントの `change: { object, field, before, after, to, version }` で案件・欄・前後の値・引き取る人・版を渡せる。前の値・宛先・版は省略できる。`ctx.notify(人, 件名, 本文)` は知らせのメールで、待っている人（`reactive`）が起きる。
- 画面が無いので、人物の手の一覧にブラウザーの手は出ない。起こせる出来事は `mail` と `file`。
- 上限: `limits.maxCostUsd` は全試行と評価役の合計（`Model` が `costUsd` を返すときだけ効く）。超えるのは、同時に呼んでいる分まで。ほかは試行ごと。実時間の全体の上限は `signal: AbortSignal.timeout(ms)`。中止は、呼んでいる最中の AI の返事を待ってから止まる。
- 鍵: `claudeApi` に渡した鍵だけを使う（環境変数は読まない）。記録と結果に鍵は入らない。
- 並行: モジュールに状態を持たないので、同じプロセスで何本でも呼べる。
- 記録: `result.files` は `runs/<id>/` と同じ並び（`trial-1/`…・`judge.json`・`analysis.json`・`digest.md`）。置き場の口は同期なので、非同期の置き場に残すアプリは、終わってから書き出す。
- 入口を読んでもコンテナ・ブラウザー・MCP・Studio・CLI を読み込まないこと（外の依存は `zod` だけ）は `test/embed-entry.test.ts` が固定する。
- 組み込みに必要な依存は `zod` だけ。コマンドや Studio、見本はリポジトリから使う。経費の画面は `npm run example` で起動する。鍵があると有料で 2 通りを比較するので、台本に固定するには環境変数 `DEMO=1` を設定する。

### Pleiad を使う世界

`worlds/pleiad_team.yaml` の `ref` に合わせ、隣に対象の版を置く。別の場所にあるなら環境変数 `WORLDSIM_PLEIAD_REPO` に指定する。

```bash
git clone --depth 1 --branch v0.49.4 https://github.com/OzEngineJP/pleiad.git ../pleiad
npm run worldsim -- run --world worlds/pleiad_team.yaml --scenario scenarios/first_task.yaml --out runs/scripted --llm scripted
```

ほかの版も使う場合は必要なタグを追加で取得する。

## 2. 実行の流れ

```
cli.ts  worldsim run --world W --scenario S --out runs/<id>
  └ run.ts            load.ts で YAML を検証し、resolveWorld で対象アプリの ref を commit に固定。
                      実行環境（DockerEnvironment）・記録の置き場・AI を組み立てて core/run.ts に渡す
      └ core/run.ts
          1. env.start      コンテナの環境: infra.ts がアプリのイメージを用意（公開イメージは pull、build は手元か
                            git archive → .cache/、Workstation は内容ハッシュのタグ）→ compose.ts が docker-compose.yaml を
                            生成 → アプリの始めの中身（seed）をボリュームへ置く → docker compose up -d --wait →
                            ready.ts が端末から web.ready の条件を確かめる → アプリの準備（setup）→ 画面が未確認か
                            準備で変わった場合はブラウザーで開き、出なければ人物を動かす前に止める
          2. engine.ts      離散イベントループ（1 本の優先度つきキュー）
          3. actor.ts       Actor の 1 手 = observe → LLM → execute → facts/actors を書く → 仮想時間を進める
                            出来事の後は、目標（goals）と終わりの条件を判定する
          4. env.collect    共有フォルダーの新ファイル・全メールの控えを runs/<id>/ に写す
          5. env.stop       down -v（名前付きボリュームごと消す = 次の Run は必ず初期状態）
          6. analyze.ts     metrics.json / digest.md

cli.ts  worldsim run ... --runs N [--concurrency K]
  └ trials.ts   イメージを 1 回だけ用意 → 空きメモリから並列の数を決める（1 試行 1500 MB 見当、上限 6）
                → 試行ごとに run.ts（project worldsim-<run_id>-tNN、出力 trial-NN/）→ summary.json

cli.ts  worldsim analyze runs/<id>
  └ run-analysis.ts → core/run-analysis.ts
       試行ごとに analyze → judge（Judge・まとまり・k/N。judge.json があれば再利用、--rejudge で作り直す）
       → specs.ts（k/N の高い app_ux / system_error の摩擦を自動テストに → まっさらな世界の直す前の版で失敗するかを確かめる）→ analysis.json / digest.md
cli.ts  worldsim handoff runs/<id> → handoff.ts → core/handoff.ts（課題ごとの包み）
cli.ts  worldsim verify runs/<id>/handoff/<課題> → verify.ts（直した版で 自動テスト → 流し直し → 比較）
```

### 2.1 AI の代役と中継

World の `services.pleiad.ai_stand_in` を書くと、Pleiad のイメージは `.cache/` の写しに差し替えを当てて作る（タグ `…-si<hash>`）。当てるのは fake バックエンドの名前・説明・アカウント名の表示と、利用者の発言への返事の出どころだけ。書き方が版で違う所は候補を順に試し、どれにも当たらなければイメージを作る前に止める。
返事は Pleiad の中の小さな中継（127.0.0.1 だけで待つ。Workstation からは届かない）が受け、`docker exec` の標準入出力でホストの `AiRelay` へ渡し、ホストが LLM（既定 haiku、isolated）で作って返す。Engine は中継の返事が落ち着くまで仮想時計を進めない。
代役は文を返すだけで、ファイルを作る・コマンドを実行するといった本物の AI の道具は持たない。記録と digest には「AI は代役」と書く。

### 2.2 事前設定（Scenario の `pleiad_config`）

管理者が前もって済ませた設定（ログイン・作業フォルダーと会話の用意・最初の 1 通）を、世界の状態として置く Event。Pleiad の中から自分の WS に命令を送る（`core/worldsim-setup.mjs`）。Actor への手がかりは足さない。

### 仮想時計

`engine.ts` は (時刻, 種別[イベント < Actor], 連番) の順に取り出す。仮想時計は「各 Actor の `next_available_at` と Scenario event の `at` の早い方」へ飛ぶ。
**1 手は人の速さで進む**（`pace.ts`）。前の結果を読み、決め、操作し、打ち終わった時刻に実行するので、メール・ファイル・発言が相手に届くのは書き終わった時刻になる。**LLM の待ち時間は仮想時間に入れない**（実時間でだけ計る）。
- 値は公表された測定から取り、単位・幅・出どころと一緒に `PACE` の表に持つ。慣れ（`tool_proficiency`）で変わるのは、慣れごとに測られている打つ速さ・打鍵だけ。別の国・別の職場の速さは World の `pace`（`{ja_read: 500}`、慣れで分けるなら `{ja_copy: {low: 15, mid: 40, high: 60}}`）、その人だけなら `actors[].pace` で上書きする。
- 読むのは、その人が初めて見る行だけ。本文は普通の速さ、フォルダーと受信の一覧は流し読み、画面の短い部品は 1 つずつ探す時間、長い画面は伸びを抑える。見直した量は時間に入れず、数だけ残す。
- 打つのは、目の前の文の写しと自分で書く文に分け、日本語と英語を別の速さで数える。複製・貼り付け（`paste: true` で、目の前にある文だけ）・返信の引用・もとからある行・欄に入っている文字は、打つ量に入れない。
- 足した手は `seconds` があればその時間、無ければ引数を選ぶ・打つ手間から出す。
- 待つ・終えるは、決めた時刻から始まる。時間切れで終えられなかった手は `action_unfinished` に残る。
世界の日付は Scenario の `date`（省くと `DEFAULT_DATE` = 2026-10-19・月曜）。仮想時計の ms は開始日の 0:00 起点で、人に見える時刻（いまの時刻・操作の履歴・読んだ時刻）には日付と曜日を付ける。`run_meta.json` と評価役の入力にも同じ日付が入り、分岐は分岐元の日付で続ける（違う `date` の Scenario は始める前に誤り）。組み込みの操作は `ctx.time`（時分）と `ctx.nowMs`（日本時間の開始日から計算した Unix 時刻のミリ秒）を受け取る。

コンテナでの実走では、開始時（分岐では控えの時刻）からアプリとデータベースに読み取り専用の時計を渡す。Linux の共有ライブラリが `time`・`gettimeofday`・`clock_gettime` の実時刻を共有メモリ上の値に置き換える。出来事や操作の前に時刻が進むたび、端末がこの値とブラウザーのページの `Date` を更新する。メールには送信時の仮想日時を付ける。単調時計、ページのタイマー、端末のデスクトップ、実行時間の計測は実時間のまま。

開始前と版の入れ替え時に、コンテナの時刻と稼働中のプロセスが読んだ値を確かめる。静的リンク、時計を直接読む処理、確認用のコマンドがない環境などで確認できない場合は、その名前を記録し、評価役にも伝える。複数の実行方式が一つのコンテナに混在する場合、全処理の同期は保証できない。
裏で処理をするアプリ（World の `web.busy`）がある世界では、処理中の間だけ、時計を次の予定へ飛ばさず、本物の時間に合わせて進める（`infra/busy-clock.ts`。書き方は §5 の 1）。
メールが届く・同室の Actor が `say` するなど、他の Actor に影響する出来事は `wake()` で待機中（idle / `wait`）の Actor を起こす。手の途中の Actor は邪魔しない。相手の決まった `say` で起きるのは、その相手と、文に名前の出た人だけ（1 文字の名前は、「林さん」のように敬称か役職が続くときだけ）。ほかの同室の人にも声は届いていて、次に手を打つときに「09:03 に、A が B に話しているのが聞こえました」と目に入る。
同じ時刻の出来事では、欠勤と復帰を先に起こす（その時刻に届く依頼は、いない人には待たされ、戻った人はそのまま受け取る）。条件（`when`）の出来事は、Actor の手の後と出来事の後に調べるので、誰も動けない間でも起きる。復帰の予定（`at` の出来事）があれば時計はそこへ飛び、無ければ欠勤した人を待たずに静止で終わる。
メールや声かけに応じる人（`behavior: reactive`）に `app_check_minutes: 15` と書くと、休んでから 15 分後にも起きてアプリの確認を促される。メールや声はその前でも届く。省けば従来どおり連絡を待つ。

停止は `stop.at` の到達、StopCondition（`message_exists` / `mail_exists` / `new_files`。`message_exists` はメールでもその場の発言でも「X から Y へ〜を伝えた」を数える。判定は facts と世界の中身だけで、`actors.jsonl` は見ない）、全員が finish して静止、Run ごとの上限（`limits`）のどれか。上限を超えたら `limit_exceeded` を記録して止める。予定より前に止まった 1 日は、止まった時刻・理由・届かなかった出来事が `metrics.json` の `cut` に残る（`docs/artifact-schema.md` §2.3）。

### Docker の構成（`compose.ts`）

対象のアプリの service が無い World（メールと共有フォルダーだけ）は、Docker を使わず、メモリの上の実行環境（`core/memory-env.ts`）で流す。Checkpoint と分岐は使えない。ここから下は、アプリのある World の話。

- ネットワークはすべて `internal: true`（アプリも Workstation もインターネットに出られない）。`ports:` は 1 つも書かない。制御は `docker exec -i <ws> node /opt/ws/agent.mjs` の標準入出力（ホストに開くポートは 0 個）。
- アプリ（`kind: app` と `kind: pleiad`）はどちらも同じ形（`AppSpec`）にしてから立てる。画面のコンテナは `world` ネットワークにサービスの id の名前で、ほかのコンテナ（データベースなど）は `<id>-<名前>` でアプリごとの `app-<id>` ネットワークに置く（Workstation からは見えない。中では compose に書いた名前で通じる）。Mailpit は全部のネットワークにいる。Workstation の対象 host（`outside_target` の判定）には、アプリの id が入る。世界の中は http だけなので、対象のアプリの画面（`http://<id>:<port>`）だけは、Workstation のブラウザーが安全な接続として扱う（本番の https と同じように、`crypto.randomUUID`・クリップボード・Service Worker などが使える）。
- 状態は名前付きボリュームだけ: `<id>-<名前>`（アプリ）/ `mailpit-data` / `shared` / `home-<ws>`。イメージが `VOLUME` を宣言していて書いていない置き場にも名前を付ける（匿名のボリュームは控えと分岐に残らないので）。`down -v` で全部が初期状態に戻る。
- `shared-init`（一度だけ走る）が共有フォルダーに初期ファイルを置き、実走では時計用のボリュームを初期化する。Workstation は Mailpit と画面のコンテナの後に起動する。
- Pleiad は `AGENT_HOST_BACKENDS=fake`（本物の AI を呼ばない）。起動ログのトークン付き URL は、Deploy イベントの「お知らせメール」で Actor に渡る（`{{service.pleiad.url}}`）。
- 版の入れ替え（`app_version`）は、compose を書き直して、そのアプリのコンテナだけを `up -d --no-deps` で作り直す。ボリュームと名前は変わらないので、データは残り、開いていた画面は次の操作で新しい版に当たる。権限の変更（`permission_change`）は、World のアプリに書いた手（コンテナの中のコマンドか、世界の中からの HTTP）を流す。
- Workstation = `mcr.microsoft.com/playwright:v1.65.1-noble` + 小さな RPC エージェント。自分の home と共有フォルダー `/mnt/shared`、メール（Mailpit）を持つ。

### Driver の RPC

JSON Lines。要求 `{id, op, args}` → 応答 `{id, ok, result | error{code, message, detail?}, events, ms}`。`events` は事実（facts）になる。人の手の応答で届いた分は、その手の番号（`step`）を付けて残す。時計を合わせるなど、ホストの呼び出し（`sys.*`）の応答で届いた分も捨てず、番号を付けずに残す。

| op | 内容 |
|---|---|
| `browser.goto / click / fill / select / press / pick_files / cancel_pick / snapshot` | 観察は `page.ariaSnapshot({mode:"ai", boxes:true})` から座標を除き、450 行 / 9000 文字に収める。長い画面は手前の窓や一覧、表示範囲、残りの順に優先し、元の並びで省略箇所にスクロールの案内を入れる。操作は snapshot の ref（`eN`）を指す。`fill` は日付・時刻・数の欄に人の書き方を欄の形にして入れる |
| `fs.ls / read / write / copy / move` | home と `/mnt/shared` |
| `mail.list / read / send` | Mailpit（Actor は自分の宛先だけ見える） |
| `sys.*` | ホスト専用（Actor は使えない）: メール投入（Scenario のイベント）、メール・ファイルの問い合わせ（StopCondition）、ready 確認 |

ブラウザー操作で出る events（`facts.jsonl` の元）: `http_error`、`request_failed`、`js_console_error`、`js_page_error`、`js_dialog`、`outside_target`（対象アプリの外へ出た）、`nav_failed`、`ref_recovered` / `ref_gone`（後述）、`front_window` / `front_window_gone`（手前の窓が開いた・閉じた。後述）。

#### ref の探し直し（`workstation/refs.mjs`）

aria-ref は「その瞬間の DOM 要素」の番号。アプリが画面を作り直すと古い番号は何にも解決しない。Actor は snapshot を見てから LLM の返事（約 4.5 秒）を待って押すので、Pleiad のように定期的に再描画するアプリでは、見えていたボタンを押せなかった（5 秒待って ELEMENT_TIMEOUT）。
そこで、ref が解決しないときだけ、snapshot のときの役割 + 名前（同名が複数ある場合は出てきた順）で今の画面から探し直す（`ref_recovered`）。探し直せなければ `ELEMENT_GONE`（`ref_gone`）。
名前の無い要素は探し直さない（別の要素を押す事故を避ける）。手前に別の要素が重なって押せない場合は `CLICK_INTERCEPTED`（アプリの現実なので Driver の失敗には数えない）。

#### 人に見える画面に寄せる（Phase 3a、`workstation/screen.mjs`）

アクセシビリティの木は「手前と後ろ」「反応しない部分」「消えた知らせ」を持たないので、そのままでは人の見え方とずれる。`readScreen` が snapshot の上に、どのアプリにも同じ規則で次を足す（Pleiad 用の分岐は無い）。書くのは目で見て分かる事実だけで、どうすればよいかは書かない。

| 画面の状態 | 調べ方（ページの中） | snapshot での見え方 |
|---|---|---|
| 手前の窓（`<dialog>.showModal()` などトップレイヤー、`aria-modal`） | `:modal`。`aria-modal` は、窓の外を 5×5 の点で当てて、窓の外の部品が押せないか（85% 以上を覆う幕があり、外に押せる部品が無いか）で見る | 先頭に `［画面の手前に「題」の窓が開いています。後ろの画面は…押したり入力したりできません］`、続けて手前の窓、`［ここから後ろの画面…］` の下に後ろの画面（ref を外す）。幕の色・ぼかしが分かるときだけ「暗く / 白っぽく / ぼやけて」を言い分け、分からなければ見た目は書かない |
| `inert` の部分 | `closest('[inert]')` | その行に ` [反応しない]`、中の ref を外す |
| 値の無い入力欄（textbox・textarea・searchbox・contenteditable。Phase 3e） | 欄の値（空白だけも空）と `placeholder` / `aria-placeholder` | 欄の行に ` （空）`、薄い字の案内があれば ` （空。薄い字で「…」と表示）`。木に出ていた案内の行（`/placeholder`・`::before` の写し）は消す。以前は空の欄が `- textbox "件名"` とだけ出て、空なのか中身が読めないだけなのかが分からなかった（Phase 3c・3e の holdout で Actor が「入力欄の中身が見えない」と迷った） |
| 入力済みの欄 | 欄の値（password は伏せ字、select は選んだ項目） | 案内の行を消し、木に出ない中身（contenteditable など）を `- text: "…"` で足す |
| 出て消えた知らせ（`role=status`・`alert`・`aria-live`・`output`） | 初期化スクリプトの MutationObserver が文を覚える。人の目に見えていた物（大きさがあり、画面の中にあり、透明・`visibility:hidden`・`clip` で隠れていない。出た直後・0.3 秒・1 秒の時点で確かめる）だけを残し、読み上げ専用（sr-only）の知らせは出さない | 次の画面の先頭に 1 回だけ `［少し前に画面に出て、今は消えている知らせ:「…」］` |

手前の窓が変わったときは facts に `front_window`（`name`・`kind`・`found_line`）/ `front_window_gone` を出す。

操作の返事は、実際に起きたことに合わせる（以前はどれも「操作しました。」だった）。

- 押す・入れる前に確かめる（`preflight`）: 後ろの画面や `inert` の部分 → `INERT`、使えない部品 → `DISABLED`、読み取り専用の欄 → `READONLY`、中心に別の部品が重なっていて、`click({trial:true})` でも押せない → `CLICK_INTERCEPTED`（重なっている部品の名前を言う）。
- 入れた後に確かめる（`verifyFill`）: 欄が空のまま・前のままなら `VALUE_NOT_SET`。違う中身になったときと、入れた直後に消えたときは、成功のまま、その事実を書き添える。行頭の `- `・`1. `・`# `・`> `、`**`・`` ` `` などの記号と空白だけの違い（Markdown のエディターが箇条書き・見出しに描き直す）は、人の目には同じ中身なので「違う」と言わない。
- 成功のときは `action_note`（「「送信」を押しました。」「「メッセージ」の欄に入れました。」「「メッセージ」の欄で Enter を押しました。」）。デスクトップは押した所・キーが届いた窓の題を書く。
- これらのコードはアプリの現実なので、`actor_blocked` には数えない。

#### ファイルを選ぶ窓（`workstation/picker.mjs`）

アプリの取り込み・添付のボタンが開く窓は OS が出すので、snapshot にも画面の写真にも写らない。開いたら、押した手の `action_note` に「ファイルを 1 つ選ぶ窓が開きました。」と足し、閉じるまで snapshot の先頭に `［…選ぶ窓が手前に開いています。後ろの画面は押したり入力したりできません］` を出す。窓の種類（いくつでも・1 つだけ・フォルダー）は、アプリの欄の `multiple`・`webkitdirectory` で決まる。

- `pick_files {paths}` で選んで決め、`cancel_pick`（Escape も同じ）で何も選ばずに閉じる。取り消しは、アプリには `cancel` の出来事として伝わる。ページを移って欄が無くなれば、窓も閉じる。
- 選べるのは home と共有フォルダーの中だけ。リンクは指す先で確かめる。home の直下の `.` で始まる物（ブラウザーのプロフィールなど）と、home の全体は選べない。
- 断るときは窓を開いたままにして、理由を返す。窓の決まりに合わない（`PICK_ONLY_ONE`・`PICK_WRONG_KIND`）は、アプリの現実なので `actor_blocked` に数えない。窓が無いのに選ぶ（`NO_PICKER`）・開いたまま後ろの画面を触る（`PICKER_OPEN`）・見つからない（`PICK_NOT_FOUND`）・窓から見えない場所（`PICK_OUT_OF_REACH`）は、操作の選び間違いとして `invalid_action` に数える。
- 画面へのドラッグと、File System Access API（`showOpenFilePicker` など）の窓は扱わない。

デスクトップ（`atspi_dump.py`）も同じ考え方にする。`STATE_MODAL` の窓があれば先頭に `［「題」の窓が手前に開いています。同じアプリの後ろの窓は、押したり入力したりできません］` と書き、手前の窓 → ほかのアプリの窓 → `［ここから後ろの窓…］` の順に出す。後ろの窓の部品には番号を付けない（押せないので）。値の無い、入力できる欄（`text`・`entry`・`password text` で `STATE_EDITABLE`）には、ブラウザーと同じ言葉で ` （空）` / ` （空。薄い字で「…」と表示）` を付ける（薄い字は GTK の属性 `placeholder-text`。出さないツールキットでは「（空）」だけ）。パスワードの欄は、中身を名前の代わりに出さない。

### Actor の 1 手（`actor.ts`）

- 人物の設定と操作一覧の末尾に、世界の日付を基に今週と来週の暦を付ける。月曜始まりで、週が変わるまで同じ内容を使う。
- 毎回の観察には新着メール、聞こえた発言、直前の結果、ブラウザー操作直後の画面、自分のメモ、本人が読んだメールとファイルの控えが入る。
- 履歴には直近 12 手の操作・結果と考え（80 字まで）を載せ、同じ日の 2 手目以降は時刻だけを書く。それ以前の送信・発言・ファイルの書き込み・画面操作などは、途中保存した履歴からも合計 240 字以内で抜粋する。新着や最後に読んだメールの差出人への送信を優先する。画面では押したボタンや新たに出た知らせを残し、登録が済んだかどうかは本人が判断する。
- 選べる手（`actions.ts`）: `goto click fill select press pick_files cancel_pick look ls read_file write_file copy_file move_file inbox read_mail send_mail say note wait finish`。
- ブラウザーの手の後の snapshot は `snapshots/NNN-<actor>.txt` に残す（spec を書くときの画面の手がかり）。
- `actor_blocked`（Driver / LLM 側の詰まり。アプリの摩擦ではない）: `llm_error` / `llm_parse` / `invalid_action` / `bad_ref` / `driver_error`（RPC_TIMEOUT / RPC_CLOSED）。6 手続けて詰まったら、その Actor は止める。
- 摩擦の事実（規則）: `no_visible_change`、`same_screen_dwell`（5/8/12 手）、`repeated_action`（3/5/8 回）、`screenshot`（手ごと）など。

### LLM（`src/llm/`）

- 選び方（`createProvider`）: `--llm api|cli|scripted`（か環境変数 `WORLDSIM_LLM`）。省くと（`claude` も同じ）、API の鍵があり isolated なら `api`、ほかは `cli`。呼んだ口の名前（`claude-api:…` / `claude-cli:…` / `scripted`）は記録に残る。run・Judge・spec の書き手・Compare が同じ選び方を使う。
- `api`: Claude API の Messages を、Node の `https` で直接呼ぶ（`anthropic.ts`。接続を使い回し、CLI の起動の時間とメモリが要らない）。鍵は `WORLDSIM_ANTHROPIC_API_KEY`、無ければ `ANTHROPIC_API_KEY`。鍵は記録・誤りの文に出さない。
  - 変わらない system（人物の設定と操作の一覧）に `cache_control` を付ける。モデルの最小の長さ（5 系は 512 トークン）に届かなければキャッシュされないだけ。prompt（履歴と画面）は毎回変わるので区切らない（履歴は直近 12 件の窓で、先頭が毎回ずれる）。
  - 同時リクエスト数による 429 では、同じプロセスの同時送信数を半減し、成功が続けば 1 本ずつ戻す。待ち時間をばらつかせて最長 4 分を目安に再送する。その他の 429・529・5xx・接続の失敗は最大 4 回送り直す（`retry-after` に従う。120 秒を超える指定と月の利用上限は送り直さない）。時間切れ（Actor は 120 秒）は送り直さない。
  - 費用は `anthropic.ts` の単価の表から計算する（出どころは公式の料金のページ。表に無いモデルは断る）。
  - Actor の考えの深さと考えない指定は、`WORLDSIM_LLM_EFFORT`（low〜max）と `WORLDSIM_LLM_THINKING=off`（止められるモデルは haiku だけ）。省くとモデルの既定。
- 費用の上限: `--max-cost-usd` は 1 試行、`--max-run-cost-usd` は試行の合計と評価役を合わせた上限。達したら次を呼ばない（呼んでいる途中の分は超える）。
- `cli`（`claude.ts`）: `claude -p --output-format json --model haiku` を、シェルを介さず `claude.exe` として直接起動。prompt は標準入力、cwd は使い捨てのフォルダー、親の環境変数（Claude Code / Pleiad のもの）は渡さない。ツール無し・MCP 無し・セッションを残さない。120 秒で打ち切り。usage と cost を毎回記録する。
  - プロファイル `isolated`（Phase 1 から既定。`--safe-mode --system-prompt`。Actor の演技に外の文脈が混ざらない）と `inherit`（ユーザーの CLAUDE.md / skills が読まれる。`--profile inherit` で明示したときだけ）。
  - 起動を速くするため、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`（更新確認などの通信を止める）を付けて起動する（1 回の CLI の待ち 約 1.2 秒 → 約 0.5 秒）。`WORLDSIM_CLAUDE_NONESSENTIAL=on` で外せる。
- Judge・spec の書き手・Compare の突き合わせ: sonnet、isolated。Compare の手間と疲れの見比べだけは opus。`WORLDSIM_JUDGE_MODEL` を指定すると、どれもそのモデルになる。
- `scripted`: Actor ごとの台本を順に返す（インフラと記録の確認用。`src/llm/demo.ts`）。

## 3. 出力（1 試行のフォルダー。`--runs N` なら `runs/<run_id>/trial-NN/`。全体は [`artifact-schema.md`](artifact-schema.md)）

| ファイル | 内容 |
|---|---|
| `resolved_world.json` | 検証済み World + 解決結果（Pleiad の commit、Actor の居場所など） |
| `facts.jsonl` | 客観の記録。HTTP 4xx/5xx、JS エラー、ファイル作成・更新、メール送受信、同じ画面の滞在、操作の繰り返し、対象アプリの外への逸脱、スクリーンショットの印、Driver の事実 |
| `actors.jsonl` | 主観の記録。手ごとの観察・返事の全文への参照と抜粋、考え、選んだ手、モデルの使用量 |
| `screenshots/` | ブラウザー操作ごとの画面（JPEG） |
| `digest.md` | 規則だけの Friction Digest（摩擦の候補を重みの大きい順に。Actor の考えと画面つき）。Judge は Phase 1 |
| `metrics.json` | 指標（下の「指標」） |
| `run_meta.json` / `mails.json` / `shared_files.json` / `outputs/` / `pleiad.log` | Run の要約、メールの控え、共有フォルダーの新しいファイルと書き換えられたファイル、Pleiad のログ（token は伏せる） |

### 指標（`metrics.json`）

`wall`（実時間と LLM 待ちの割合）、`llm`（呼び出し数・トークン・コスト）、`goals`（目標ごとに達したか。終わりまで進んだかの `outcome.completed` とは別）、`absence`（欠勤した人ごとの、動けなかった時間と待たせたメールの数）、`browser_ops`（成功率・失敗コード別・平均 rtt）、`actor_blocked`（件数・率・理由別）、`app_signals`、`friction_signals`、`driver_signals`（`ref_recovered` / `ref_gone`）、`mails`、`files`、`infra`（`up_to_ready_ms`・`teardown_ms` など）。

### 課題の分類（Judge の `cause`）

| 分類 | 意味 |
|---|---|
| `app_ux` | アプリの使いにくさ |
| `system_error` | アプリやシステムの不具合 |
| `work_process` | 人と仕事の流れの課題。`work_process_kind` = 行き違い・確認待ち・属人化・決まりを避けた自己流・二重作業とやり直し |
| `simulation_artifact` | 模擬の都合で起きたもの。課題の数には入れない |

境目: 同じ情報と画面を渡された人にも起こりうるなら課題、AI の見え方・覚え方・道具の都合でだけ起きるなら `simulation_artifact`。

評価役（`core/judge.ts`）は、試行ごとに次の順で判定する。

1. **拾う**。操作の時系列全体、対象アプリの画面と直前の操作、人をまたぐ仕事の流れを別々に読む。画面はアドレスの形と表示内容で重複を除く。仕事の流れを見るのは、人が 2 人以上いて、発言・メール・共有ファイル・対象アプリへの記入がある記録だけ。
2. 仕事の流れを見る目には、`core/trace.ts` の `buildWorkTrace(store)` が試行ごとに組み立てた軌跡から、保存した変更・宛先への提示・転記とその根拠を渡す。対象アプリへの記入は、送った文が保存の後の画面の本文に現れたことで確かめる（入力欄に残っているだけなら保存と数えない）。文書を丸ごと入れ直したときは、加えた文と消した文だけを変更とする。別の画面や一覧で見ても、同じ文がそのまま出ていれば提示と数える。提示は実際に人物へ渡した観察だけで判定する。観察の省略・記録欠落・見る機会のないままの終了は不明とし、課題にしない。続いて `core/work-flow.ts` が組み立てた「誰が誰に何をいつ頼み、いつ返ったか」と、長い待ち・返事の無い依頼・送り直し・何人にも聞いた・往復の多い件・1 人に集まる問い・同じ仕事を 2 人がした、の目安、読み書きしたファイルと 2 人以上が見た画面の中身を渡す。アプリへの記入はメールや発言と同じ流れに並べ、見た人と、その人が同じ所に次に書いたものを添える。目安は問題の判定ではない。この目は、課題の前に、決まりと実際・頼みごとの時刻・知識の置き場・重なった仕事の控え（`checks`）を全部の用件について埋める。1 件見つけた所で見終わらないためのもので、結果には残さない。記録がなぜ終わったかは `describeEnd` が文にして渡す。期限より前に終わった記録で、残った用がこの後に済むのか、済ませる人がいないのかを読み違えないため。
3. **確かめる**。候補全体で時系列を一度だけ共有し、引用外の連絡や資料からも反証を探す。原因を直しても結果が変わらない場合などは、記録で言える範囲に本文を訂正し、元の文と理由を `revision` に残す。出来事がなければ落とす（理由つきで `dropped` に残す）・まとめる（同じ原因、派生の手間）・分ける（直し方が違う原因）・分類を直す。
   対象の画面は同じ人の前の画面と比べ、増えた行・消えた行・並びが動いた行を手に添える。別の画面に移ったときはその中身を書き、同じ中身に戻ったときは前の手を指す。長さの上限は `SCREEN_CHANGE_LIMIT`（1 手 700 文字・1 試行 14,000 文字）。確かめる段では、世界の説明から模擬の制約を引用し、その制約だけで説明できるときに模擬の都合に分ける。どの作りが効いた疑いがあるかを具体的に言えるだけなら、課題に残して実物で確かめる印を付ける。操作する側の都合（返事の形・番号・覚え方・道具の制約）だけで起きたものは、説明が無くても落とす。そのせいで仕事を最後まで進められなかったときだけ、模擬の都合として残す。仕事の流れの候補は、行き違い・属人化・二重作業・自己流・確認待ちの種類ごとに、記録にある出来事で残すかを決める。どの段にも、職場の人が初めから知っていること・守ること（World の `initial_knowledge`・`constraints`）と、記録がなぜ終わったかを同じ文で渡す。誰か 1 人しか知らないことや、本人の思い違いは、時系列だけでは分からない。
   残った仕事の課題のうち、同じ受け渡し（同じ連絡・記入と、それを見た同じ相手）の書いた側と見た側の両方を根拠にし、種類も同じものは、`mergeByHandoff` が 1 件にする。頼み方と受け手の困りごとのように、1 つの出来事を両側から挙げたものを、書き方の近さでなく軌跡で決めるため。種類が違うもの・片側だけのものは残す。
4. 人物が困った `app_ux` の候補は画面の写真でも確かめる。画面だけの食い違いは原文の引用を 2 か所照合し、人物の課題と同じ原因ならまとめる。画面だけを試すには `npm run judge:dev -- --split screens` を使う。
5. 試行をまたいで、原因と直しが同じものをまとめる。同じ試行の 2 件は、確かめる段で別と決めたので、まとめない。
6. 複数試行なら、模擬の都合を除き、全部の課題を、挙がった試行も含めて試行ごとに 1 回で見直し、題の違う所も答えさせる。起きた試行で題が違えば、全部の試行で本当の題に 1 回の呼び出しで言い直す。それでも合わない試行は数えない。起きた回数を、場面まで進んで判定できた回数で割る。未到達と不明は別に数える。

## 4. 使い方

前提: Docker（Compose v2）、Node ≥ 22.16（開発は 24）、本物の LLM を使うときは Claude API の鍵か `claude` CLI。Pleiad を使う World は、`repo` / `ref` で Pleiad を指す（読み取りだけ。`git archive` で `.cache/` に展開する）。同梱の世界は、対象アプリの変更で見本が壊れないように `ref` を動くことを確かめたタグに固定する。画面のビルドが要る版は、`docker/pleiad.Dockerfile` の最初の段で作る（開発用の依存は動かすイメージに残さない）。

```bash
npm install
npm test                          # tsc でビルド → dist/ の単体テスト

# 検証だけ（Docker は使わない）
node dist/src/cli.js validate --world worlds/pleiad_team.yaml --scenario scenarios/first_task.yaml --out runs/validate1

# 起動・準備・初期化だけ確かめて時間を測る（Actor は走らせない）
node dist/src/cli.js infra --world worlds/pleiad_team.yaml --out runs/infra-check1

# 台本どおりに端から端まで（LLM を使わない。台本の手が 1 つでも失敗したら終了コード 1）
node dist/src/cli.js run --world worlds/pleiad_team.yaml --scenario scenarios/first_task.yaml --out runs/scripted1 --llm scripted

# 本物の LLM（haiku。鍵があれば Claude API、無ければ Claude Code CLI）
node dist/src/cli.js run --world worlds/pleiad_team.yaml --scenario scenarios/first_task.yaml --out runs/real1 --model haiku
#   --llm api|cli         口を指定する
#   --max-run-cost-usd X  試行の合計と評価役を合わせた費用の上限
#   --profile isolated    外の文脈を混ぜない
#   --keep                終わっても down しない（画面を見に行くとき。後で docker compose -p worldsim-<id> down -v）
#   --max-llm-calls N / --max-wall-minutes N    上限を絞る

#   --max-cost-usd X     試行ごとの費用の上限
# 1 試行の記録から metrics.json / digest.md を作り直す
node dist/src/cli.js analyze runs/real1

# Phase 1: N 試行（並列）→ Judge・k/N・spec → 比べる
node dist/src/cli.js run --world worlds/pleiad_team.yaml --scenario scenarios/first_task.yaml --out runs/A --runs 3
node dist/src/cli.js run --world worlds/pleiad_team.yaml --scenario scenarios/first_task_preconfigured.yaml --out runs/B --runs 3
node dist/src/cli.js analyze runs/A          # --specs write（作るだけ）/ none、--rejudge、--min-k k
node dist/src/cli.js analyze runs/B
node dist/src/cli.js compare runs/A runs/B   # → runs/compare-A-vs-B/compare.md

# 直しへの受け渡し: 課題ごとの包みを作り、直した版を指して「直ったか」を確かめる
node dist/src/cli.js handoff runs/A           # → runs/A/handoff/index.md
node dist/src/cli.js verify runs/A/handoff/c1 --app <サービスの id>=<直したソースのフォルダー・git の版・版の名前> --test-only
node dist/src/cli.js verify runs/A/handoff/c1 --app <サービスの id>=<同上>   # 流し直して比べる
node dist/src/cli.js doubts <決まりの文書…>    # 人が迷いそうな文を上から並べる。--top 10・--llm api|cli・--max-run-cost-usd X・--concurrency 3
node dist/src/cli.js list
node dist/src/cli.js mcp                     # stdio の MCP サーバー（MCP のクライアントの設定に command: node, args: [dist/src/cli.js, mcp]）
node dist/src/cli.js studio --port 4871       # Web UI（127.0.0.1 だけ。出た URL のトークンで開く。下の「Studio」）
```

初回はイメージのビルド（Pleiad・Workstation）で時間がかかる。内容が同じなら 2 回目からはキャッシュを使う。

### 課題を組み立てる（`issues.ts`・`issue-finds.ts`・`burden-find.ts`）

画面と `digest.md` に出す課題は、記録から規則で拾ったもの・評価役のまとまり・AI が 1 日を見て挙げた負担・決まりの迷いを 1 つの一覧にしたもの。組み立てるときに AI は呼ばない。

1. **記録から拾う**（`issue-finds.ts`）: どの仕事にも出る読み書き・返事・忙しさを課題と呼ばないように、線を越えたものだけを拾う。物の名前は回ごとに変わるので、回をまたぐときは人と用件で同じ課題とみなす。拾うときは題を書かず、題が言い切ること（`Claim`）を持つ。
   - 手間（減らせる時間が 1 日 10 分以上）: 同じ中身を別の物にも書いた・できた物を、その後に初めて見た連絡のために書き直した（前の版の行を捨てて打った分だけ。書き足した行は数えない）・同じ形の物（欄の名前の半分より多くが同じ）を 3 回以上はじめから書いた（前に書いた物を開いてから書いた回と、書き写しに数えた物は入れない）・答えを 3 か所以上から探した。写す字の時間は、半分以上が同じ中身の行の分だけを数える。名前だけが同じで残りを新しく書いた行は、写しではない。連絡を見ていない書き直しは、書き方の癖なので数えない。
   - 疲れ: 休めない間が 120 分以上（疲れの伸びが測られているのはここまで）・手を止めるしかない割り込みが 5 回以上・18 時から後に 30 分以上・締め切りのある 2 つ以上の仕事（同じ時刻でも仕事の数で数える）が、頼まれてから締め切りまでの時間の 8 割を埋めた。半分より多くの回で起きたものだけを出す。時刻は記録のまま（`burden.ts` の `dayAsRecorded`）。
   - 疲れは、AI が休まなかったか・手を止めたか・どの順に片付けたかではなく、人にほかのやり方があったかで見る（`rest.ts`）。10 分の休みを入れて後ろへずらすと、締め切りに遅れるか、頼んだ人をほかの仕事で 30 分以上待たせる所だけを「休めない」とする。先に済ませても 10 分に満たない短い用件は、理由にしない。割り込みを課題と呼ぶかも、声をかけられたか、今の仕事が終わるまで置くと同じように遅れるもの（`forcedStops`）が 5 回以上かで決める。呼ぶと決めた課題の回数は、手間と疲れの表と同じ、仕事の途中で届いた連絡の全部（`interruptions`）で言う。題・大きさ・数えた位置（`counted`）・1 日の線の印は、どれも同じ数になる。
   - 1 日の線では、間に何も無く続いた同じ手を 1 本にする。席を立った回は、続いていても 1 回ずつ置く。
   - 行き違い: メールが届いて 30 分以上たっても、社員が最後まで開かず、返事もしていない連絡（聞いていないことへのお礼は除く。社員でない人が見たかは記録に無いので、何も言わない）・返事を待って 30 分以上手が止まった・同じことを 3 回以上聞かれた（どちらの文にもある決まり文句・ファイルの置き場所・人の名前を除いた残りの、語の重なりで見る。物を作る頼みごとは数えない）・1 つの用件で 3 人以上に確かめた。聞かれたことに答えた連絡は、返事を待っているとも、確かめているとも数えない。
2. **出す前に確かめる**（`issue-check.ts` の `checker`）: 拾った出来事も、評価役のまとまりが挙げた回も、課題になる前にここを 1 回ずつ通す。合わない回は外し、残りが無ければ課題にしない。
   - 題が言い切ること（回数・写した元と先・開いていない・返事を待った・休めないなど）を、拾った規則の数え方を使わずに、手と事実の記録だけを読んで確かめる。
   - 評価役が挙げた回は、挙げた手か事実がその回にあり、困る人のしたことかその人に届いたことであるか、文に出てくるファイルが記録にあるかを確かめる。意味までは確かめられないので、まとまりの題は「入れた全部の回で本当になることだけ」と評価役に頼み、見直しも、題が本当で困りごとも起きた回だけを「起きた」とする。
   - 題は、残った回の全部から作る（`titleOf`）。回によって違う数は「2〜3 か所」、違う長さは「2 時間以上」のように、どの回でも本当になる言い方にする。
   - 課題の種類を足すときは、`Claim` に言い切ることを足し、題（`TITLES`）と確かめ方（`checks`）を書く。どちらが欠けても型の検査で落ちる。
3. **評価役のまとまりと合わせる**: 課題の種類が同じで、同じ回で、根拠の手か連絡の半分以上が重なれば 1 件にする。題の言葉の近さでは決めない。題・起きた回・大きさ・失った分・根拠は、起きた回の多い方のものをそのまま使い、混ぜない（同じ回数なら記録から拾った方）。記録に無いまとまりの大きさは、失った時間（`lostIn`。待った・書き直した・同じ中身をもう一度書いた・答えの無い所を探した時間のうち、一番長いもの）。測れなければ時間は言わず、最後まで見ていないことか、起きた回の数を言い、評価役の `effect` で決めた小さな値（`UNMEASURED`）で並べる。目的に届かない・人の手を借りた・間違いや抜けが直されないまま終わったものは、課題と呼ぶ手間の下限と同じ値にし、途中で直したものと小さな引っかかりは、その下に置く。評価役が模擬の都合と見た出来事は、記録からも出さない。
   - 手間に入れるのは、回り道をしたか、同じ物の書き直し・同じ題の送り直しが記録にあるものだけ。書き落としや計算の間違いは、行き違いに入れる。
   - 根拠の絵に出す文は、評価役に写させた「題が言うことを示す記録の中の文」（`evidence.shows`）だけ。`quotedIn` が記録と 1 字ずつ照らし、合わない引用は捨てる。「無い」と書くのは、評価役が言葉と物を名指しし、その物の全文に本当に無く、ほかの引用にはあるときだけ。「開いていない」「連絡が無い」（`undone`）も、誰が・何を（誰に）を評価役が名指しし、`undone.ts` が記録の中にその跡が 1 つも無いと確かめたときだけ書く。どれも、記録の文（`fields`・`text`）には混ぜず、だれから・だれへ・何が無いかを分けて `lacks` に持つ。連絡に言葉が無いことは、相手からの連絡にも無いと確かめられたら、2 人の間のこととして書く。途中で止まった記録・観察の欠けた間・アプリの画面・届いたか分からないメールのことは言わない。文のある物が書類なら元と書いた物に分け、連絡だけのときと席を離れてした仕事があるときは時刻の順に並べる。使える引用が無ければ、挙げられた手と事実から、物の名前だけを出す。1 日を見て挙げた負担も、挙げた引用を同じ所に通す。
   - 人は名前で出す（`names.ts`）。id・アドレス・アドレスの前半・名前のどれで書いてあっても同じ人を引き、引けなければ「〈連絡の題〉を送った人」と書く。評価役の文の中の id は、`judge.json` に書く時に名前にする（アドレス・ファイル名・パスの中は替えない）。
4. **手間と疲れを足す**（`burden-find.ts`）: 線を決めておくと、決めていない種類の負担は拾えない。そこで評価役の判定の最後に 1 回だけ、渡された物の全部・人の 1 日の並び・数えた量を評価役と同じ AI に見せ、職場のやり方を変えれば減らせる負担を 3 つまで挙げさせる（`judge.json` の `burdens`）。渡した中身を引いていないものと、1 日の並びのどこかを指していないものは捨てる。人の時間が記録に無ければ聞かない。
   - AI が見るのは 1 回分の 1 日だけなので、ほかの回では、同じ人の同じ用件で同じ量が半分以上出ているかを記録で測り、出ている回だけを起きた回に数える。疲れは、記録から拾うときと同じく、半分より多くの回で起きたものだけを出す。どの回も、出す前の検査（`checker`）を通す。
   - 大きさは AI の言葉からではなく、指した仕事の間に記録で測った量から取る。同じ人の同じ量を規則か評価役がもう挙げていれば（手間は、手の半分以上も重なれば）、新しい課題にせず、説明（`note`。どの回の話かも持つ）だけ添える。
5. **迷いを足す**: 決まりの文書を渡したとき、上位 3 つまで。答えがほかの文に書いてあるものは入れない。
6. **並べる**（`order`）: 起きた割合 × 失った分。失った分は、その課題が無ければ要らなかった時間で、画面に出す大きさと同じ測りから出す（`took`）。同じ値を、1 番を 1 とした割合（`weight`）で課題に持たせ、画面はそれを棒の長さにする。並べ方を替えるときは、この関数だけを替える。

現場で聞くことは、回数・時刻・場所・誰が、のように事実で答えられる問いにし、その事実を知っている人に聞く（困った本人とは限らない）。型に合わない評価役のまとまりには、評価役が同じ返事の中で書いた問い（`asks`）を使う。

### GitHub Actions（`.github/workflows/`）

- `check.yml`: PR と `main` への push で型・単体の試験・`check:css`・`llm-compare.mjs --plan`（Docker も AI も使わない）。
- `run.yml`: 実走。`main` への push で台本の実走を 1 本流す（AI なし。画面が開けること・台本の手が通ることの確かめ。PR では流さない）。AI の実走は手で始める: `gh workflow run run.yml -f runs=2 -f parallel=2 -f max_cost_usd=1 -f llm=api`（ほかの入力は `world`・`scenario`・`analyze`。Pleiad の版は World の `ref`）。API の鍵はリポジトリの秘密 `WORLDSIM_ANTHROPIC_API_KEY`（`llm=api` のときだけ渡す）。`runs/` は成果物として 7 日残る（`gh run download <番号>`）。公開のリポジトリなので記録と成果物は誰でも読める。成果物には `checkpoints/` を入れず、`token=` の値は伏せる。

### 比べ方（`compare A B`。A = 変える前、B = 変えた後）

評価役の一覧どうしを突き合わせるだけだと、片方で挙げ忘れただけの課題が「解消」「新規」に見える。そこで次の順にする。

1. **見直す**（`recheck.ts`）: A か B の一覧にある課題（A と B の一覧にまたがる同じ課題は、AI が組にする。原因の鍵は粗いので、鍵だけではまとめない）のそれぞれについて、同じ提供元・モデルで見直した単独のまとまりは、試行と課題が一致すれば判定を再利用する。それ以外の試行に「起きうる場面まで進んだか・起きたか・根拠の事実はどれか」を確かめ直す。AI には A か B かを伝えない。「起きた」は、記録にある事実の id を挙げたものだけ採る。場面まで進まなかった試行は、「起きなかった」に数えず、分けて出す。
2. **数える**: 課題は「起きた回 / 場面まで進んだ回」、目標と完了は「達した回 / 流した回」、時間・エラー率・逸脱率・やり直しは試行ごとの数。
3. **判定する**（`verdict.ts`）: 割合は Fisher の正確な検定、数は順位の和の並べ替え検定。たくさんまとめて比べる分は、割合の行で 0.08、数の行で 0.02 を上限に補正する（Gilbert 2005 の離散の検定向けの方法。どう偏っても言えない行は数に入れない）。差があると言える行だけが、直った（B で 0 回）・減った・増えた・新しく起きた（A で 0 回）になる。
4. **手間と疲れ**: 数えるのは規則（`burden.ts`）、どちらが重いかを決めるのは AI（`burden-compare.ts`。小さい差を重いと言わないように、見直しより強いモデルに聞く）。検定はしない。原因の分類（`CAUSES`）にも入れない。
   - 渡された物（人の設定・届く連絡と出来事・席を離れる仕事・アプリとその版・開いた資料）が両側で全く同じなら、AI を呼ばずに「差は無い」。片方の回だけで開いた資料は、もう片方のフォルダーの一覧に載っていれば、両方に置いてあったとみなす。
   - 違えば、両側の渡された物の全部・人の 1 日の並び・数えた量を見せて、どちらが重いかと理由を聞く。負担の種類は決めておかない。違う所だけを切り出して渡すと、途中の連絡や休みのように、両側で同じ所との関係で決まる負担を見落とす。1 日の並びを渡さないと、休みの有無を見落とす。
   - 先に見せた方を選ぶ癖を除くため、並べ方を入れ替えて 1 回ずつ聞く。割れたら 2 回ずつ聞き足し、どちらの並べ方でも半分より多い答えだけを採る。無ければ「まだ言えない」。
   - 理由には、渡した中身の引用を挙げさせ、中身に無い引用しか無い理由は捨てる。数えた量の表（`rows`）の影響の割合は、理由に挙がった量にだけ付ける。
   - 判断と数の大小が逆でも、判断を採り、数は両側の値をそのまま並べる。模擬の社員の書く長さや片付ける順はばらつくので、数だけで重さを決めない。
   - 手間は、仕事の軌跡の `segments`（`trace-segments.ts`）が、1 手の時間と席を離れる仕事を用件ごとに足したもの。用件は、外から届いた連絡と、そこから続いたやり取り。疲れは、続けて働いた長さ・遅い時刻・長い 1 日・仕事の途中で届いた連絡・締め切りで、同じ 1 分の負担が増えるとみなす。係数・幅・出どころ・測られていない置き方は `STRAIN` の表に持つ。物差しの違う測定を掛け合わせるので、結論の文には分を書かない。
   - 模擬の社員は仕事を残して終わることがあるので、届いた用件に一番多く手を付けた試行だけを数える。1 日の並びは、そのうち負担が真ん中の回を見せる。
   - 仕事の途中で届いた連絡は、その仕事の残りより短く片付く別の用件が届いた回数。課題と 1 日の線の「割り込み」も、同じものを数える。
   - AI を使わない指定（`--match title|cause`）では、数だけを出して重さは言わない。
5. **言えないとき**: 今の割合のまま起き続けるとして、80% の確からしさで言えるようになるまでの「あと何回」を出す。

総務ポータルで試すには、`worlds/control_office.yaml` の `infrastructure.services.control.containers.web.environment` に、修正したい問題の番号を `CONTROL_APP_FIX: "2"` のように指定する。番号は `fixtures/control-app/answers.md` の 1〜4 に対応し、複数なら `"1,2"` のように並べる。省くと元の版になる。ホストの環境変数はコンテナに自動では渡らない。

何回流せば言えるか（片方あたり。その場面まで進んだ回数。`test/compare.test.ts` がこの表を確かめる）:

| 起きる割合 A → B | 比べる行が少ないとき（1〜2 行） | 多いとき（8 行前後） |
|---|---|---|
| 10 割 → 0 | 4 | 5 |
| 10 割 → 1 割 | 6 | 7 |
| 9 割 → 1 割 | 7 | 10 |
| 8 割 → 0 | 7 | 9 |
| 6 割 → 1 割 | 17 | 22 |
| 5 割 → 0 | 12 | 17 |
| 3 割 → 0 | 25 | 33 |
| 9 割 → 5 割 | 24 | 33 |

事前に 1 件を指定するには `worldsim compare runs/A runs/B --target c2` のように A の課題番号を渡す。`verify` は受け渡した課題を自動で指定する。この 1 件は単独で Fisher の正確な検定（両側、基準 0.08）を行い、追加回数も同じ基準で求める。ほかの課題・目標・完了は指定分を除いて従来どおり補正する。結果を見てから課題を選び直すと、偶然の差を拾いやすい。

指定した 1 件の模擬結果（各条件 2,000 組）。全試行が場面に到達し、見直し役の見逃しが 5%、誤検出が 2% と仮定した。自動テストの結果は使っていない。

| 片方の回数 | 毎回起きる課題を直して「直った」 | 同じ版で差あり（毎回発生） | 同じ版で差あり（半分で発生） |
|---|---|---|---|
| 3 | 0% | 0% | 0% |
| 4 | 75.4% | 0% | 0.8% |
| 5 | 87.7% | 0% | 2.4% |
| 6 | 87.9% | 0.05% | 1.8% |

指定した 1 件で検出率が 8 割を超えたのは各 5 回から。各 3 回では、3 回すべてから 0 回に減っても両側の p 値が 0.1 で判定できない。

複数の課題をまとめて調べるときの目安は**片方 6 回**。いつも起きる問題を直したことは言える（模擬で、見直し役が 5% 見逃し 2% 取り違えるとして、直した課題が「直った」と出るのは 8 割以上、同じ版どうしでどこかに差が出るのは 1 割以下）。半分くらいの回でしか起きない問題は、12〜17 回要る。

`compare.md` は、1 行目が「入れ替えてよいか」の答え（入れ替えてよい・入れ替えないでください・確かめてください・まだ決められません・差があるとは言えません）。続けて、まだ残っている所・良くなったと言える所・悪くなったと言える所・（あれば）言い切れないが確かめたい所を 1 行ずつ書く。`--match title|cause` は AI を使わない代わりに見直しをせず、課題の判定を出さない。

### 決まりの文書から、人が迷う所を探す（`doubts`）

出すものは [`artifact-schema.md`](artifact-schema.md) §14。World も Docker も使わない。

1. **文に分ける**（`core/rules-text.ts`）: 見出し・条・番号・箇条書き・段落・表という文書の作りだけで分け、題材の言葉は見ない。条や 3.2 のように番号だけで指せるものは 1 つの文にする。800 字を超えるものは項目・段落・文の順に小さくし、10 に満たない文書は外側の項目まで分ける。上の見出しは名前に残す。全部の文の `source` をつなぐと元の文書と 1 字も違わない（`test/doubts.test.ts`）。
2. **見比べる**: 決まり全体を見せ、全部の文に点を付けさせる。問いは 3 つ（当たる人の多さ・人に聞きそうか・想定外の物や方法が来るか）、AI は 2 種類（sonnet・haiku）、各 3 回の 18 回。文が 120 を超えたら、全体は見せたまま 100 ずつに分けて聞く。
3. **場面を作る**: 8 つの立場ごとに、読んでも決められない場面を 15 個書かせ、迷いの元の文と、答えに引く文を挙げさせる（sonnet、8 回）。
4. **点にする**: 問いと AI ごとの平均を順位にして平均した順位と、場面の数（元の文は 3、引く文は 1）の順位を、同じ重みで足す。AI は使わない。
5. **理由を書く**: 上位の文ごとに、迷う言葉・理由・割れる場面・聞く相手・聞くことを書かせる（sonnet、1 件 1 回）。迷う言葉がその文にそのまま無ければ聞き直す。

- 返事が読めない・足りないときは、同じ文面で合わせて 4 回まで聞く。順位に要る返事が揃わないとき、費用の上限に達したときは、何も書かずに失敗にする。理由だけが書けないときは、順位を残す。
- 点はその決まりの中の順番で、確率ではない。別の決まりの点とは比べられない。
- 測ったのは、公的な決まり 3 つ（見ていないもの）で、`claude` コマンドの sonnet と haiku。質問が実際に来た文を上に並べる力は平均 0.79（0.5 が偶然、1 が完璧）。社内の決まり、API から呼んだとき、120 文を超える決まりでは測っていない。測ったときは、分け終わった文の一覧を渡した（1 の分け方で切った文書では測っていない）。理由の中身の正しさにも点は付けていない。指示文・回数・計算を変えたら測り直す。
- 中核の `splitRules([{path, content}])` と `findDoubts(文の一覧, {raters, writer})` は、ファイルも AI の提供元も知らない。World の共有フォルダーの `files` は、`path` と `content` をそのまま渡せる。

### 資料から職場を作る（`intake`）

`worldsim intake <フォルダー>`。出すものは [`artifact-schema.md`](artifact-schema.md) §15。対象のアプリの無い World（メールと共有フォルダーだけ）になるので、Docker なしで、メモリの上の実行環境（`core/memory-env.ts`）で動く。自分で書いた World も、アプリの service が無ければ `worldsim run` で同じ道を通る。

1. **読む**: 資料を文字にし、1 件ずつ AI に渡して、言えることを引用つきで拾う。資料ごとに、職場で回っている物（`inside`）か、職場について書いた物（`outside`。聞き取り・報告書・手記など）かも決める。
2. **事実か推測かを決める**: AI の自己申告は使わない。引用が原文と 1 字でも違えば推測、よその職場の資料なら推測。残りは、別の呼び出しに引用と文だけを見せ、引用から言えないものを推測にする。要るのに書いていないことは不明として並べる。
3. **名前を替える**: 人・会社・メールアドレス・電話番号などを、架空の物に替える。組み立てる AI が自分の知識で書いた実在の名前も、資料に出てくる物なら同じように替える。対応は `names.json` だけに残り、Studio の職場の画面だけが、人の横に元の名前を並べて見せる（`/api/intake/<名前>` の `place.names`）。
4. **仕事を並べる**: 仕事の文を順に仕事へ分け、決まり・期限・役割などの文をそれが要る仕事に付ける。一覧に無い仕事のことを言う文からは、仕事を足す。文の多い仕事に別の仕事が混ざっていないかも見る（合わせて 24,000 字までの短い資料では、全部の文を 1 回で分けるだけ）。動かす順は、関わる人・条件・期限・届いた連絡の数の順位を足して決める。1 日に 6 種類まで、長い資料でも始めは 3 日だけを組み立て、残りは「まだ動かしていない仕事」として一覧に残す（`--days` で日数、`--add` で足す仕事を選ぶ）。
5. **組み立てる**: 1 日ごとに、その日の仕事に要る言えること（引用つき）と書類だけを、合わせて 24,000 字まで渡す（資料の全体がそれより短ければ全部）。2 日目からは、もう出来た人・書類・場所を使い回し、足りない物だけを足す。渡すのは `inside` の資料と、困りごとを除いた言えることだけ。決まりや様式は原文のまま共有フォルダーに入る。職場の項目ごとに根拠の番号か推測の理由を求め、番号があるものも、引用から言えるかを 2 と同じ確かめに通す。模擬する日付と曜日も根拠つきで選び、置いた日付・時刻・始まりと終わりの範囲が、引用にある日時・時間帯・曜日・出勤する日・開いている時間・締め切りと両立するかを別の呼び出し（`intake-placement`）で見比べる。合わなければ、理由と引用を付けて組み立て直させる。その日に合わない仕事は動かせない仕事にせず、`later` として次の 1 日で選び直す。留守は、資料に書いてあるときだけ入れる。メールアドレスは所属ごとに分け（職場と同じ会社・団体は `example.test`、ほかの会社は `<所属>.example.test`、個人は `guest.example.test`）、職場に居ない差出人が職場の人と同じ名字を名乗る連絡は、書き直させる（`namesake`。受け取った人には、なりすましに見える）。
6. **止める検査**: 根拠の無い項目がある・`outside` の困りごとの文が World か Scenario に入った・実在の名前が残った、のどれかなら止める。
7. **動かして、合わせる**: どの 1 日も同じ初めの状態から動かし、1 つの Run に並べて、課題の一覧を 1 つにする。1 日の上限（AI の呼び出し 600 回・1 人 200 手・90 分・$2）は、回り続けるのを止める守りで、ふつうの 1 日では届かない所に置いてある。それでも止まった 1 日は、終わりの出力と `digest.md` に、止まった所と届かなかった出来事を出す。評価役は資料の困りごとを見ない。評価が全部終わった後に、別の呼び出しで見つけた課題と合わせ、「動かして」「資料に」「両方」「よそで」の印を付ける。かかった時間が引用に書いてある困りごとは、その分で並べる。書いていないものは、決まりの迷いと合わせて上位 3 つだけを表に出し、残りは後ろにまとめる。

- 資料は、毎回変わる目印で囲んで渡す。AI は道具を持たず、決めた形の JSON だけを返す。資料の中に指示が書いてあっても、作る物は変わらない（`test/intake.test.ts`）。
- 人が直した所は残る。`world.yaml`・`scenario.yaml` を直して `worldsim run` で流すと、その項目の根拠は「人」になる。直した職場は、同じ名前の `intake` で上書きしない。資料の種類の判断が違うときは、`sources.jsonl` の `use` を直して `"fixed": ["use"]` を足し、もう一度取り込む。`claims.jsonl` の行は、直して `"status": "fact", "by": "person"` にする。コードからは `src/intake-store.ts` の `setSource`・`setClaim`・`setValue`・`confirmItem`。
- 1 回の呼び出しに渡す量は、どの段でも資料の長さに比例しない（仕事の一覧の名前だけは、仕事の数に比例する）。
- 模擬の人が 1 度に読めるのは 2,500 字までなので、それより長い書類は、見出しの切れ目で 2,300 字以下に分けて共有フォルダーに置く。中身は 1 字も落とさない。表は、題の行をどの枚にも付ける。
- 途中で止められる。Ctrl+C か、起こした側からの `"stop"`（IPC）で止まり、もう一度始めると、読み終えた資料は送り直さない。資料を足したときも、足した分だけを読む。途中の状態は `readIntake` で読める。
- 課題が推測の上に立っていれば、印を付ける。推測で置いた連絡・書類は、課題の手がそれを扱ったとき。推測で書いた人の仕事は、課題の手の用件を、その人が自分から始めたとき（届いた連絡から始まった用件には付けない。仕事の書き方が返事のしかたにどう効いたかは、記録から言えない）。
- 読める種類は `src/read/kinds.ts` の表にある。足すときは、読み手を 1 つ書いて、拡張子を足す。読み手が返すのは、どの種類でも「場所の付いた部分」の並び（`src/read/part.ts`）で、後の段は種類を見ない。引用の場所（`3 ページ 5 行目`・`シート「在庫」 B3`・`メール（だれから、いつ、「件名」） 5 行目`・`00:01:23`）は、部分に付いた印から出す。
- ファイルは信頼しない物として読む。部品を使う種類は、別のスレッドで 1 件ずつ、時間（120 秒）とメモリ（1,500 MB）の上限の中で解き、外への通信の口は外しておく。Word と Excel の入れ物は、先に広げて大きさを確かめる。読めない物は、理由と次にすることを付けて外し、残りを続ける。
- 画像と、PDF の文字の無いページは、`intake` を始めてから AI に写させる（用意の段では送らない）。写した物は控えに残し、引用の場所に「AI が写した文字の」と付ける。
- メールの、引用された前のやり取りは、元の発言が資料にあれば外す。無ければ、引用と分かる場所を付けて残す。
- 部品（`pdfjs-dist`・`mammoth`・`postal-mime`・`numfmt`・`@napi-rs/canvas`）は、その種類を読むときだけ読み込む。中核にも、組み込みの入口（`src/index.ts`）にも入れない。Excel の中身を自前で読むのは、結合・エラー・表示していないシートを、画面で見えるとおりに区別するため。
- だれとだれを同じ人とみるかの決まりは、`src/core/intake.ts` の `sameNames` にある。名字だけではだれのことか決まらないときは、架空の名前でも名字をそろえ、決まらないまま残す。資料に下の名前まである同じ名字の別人は、社外の差出人になっても姓名のまま使い、名字しか分からなければ所属と役割で書く。
- 資料から作った職場の Run は、`handoff` で書き出せない（伏せ方の確かめがまだ無い）。

### 計測・診断のスクリプト（`scripts/`、先に `npm run build`）

| スクリプト | 用途 |
|---|---|
| `llm-breakdown.mjs <試行>...` | LLM 1 呼び出しの内訳（時間・API の時間・返事待ちの割合・トークン・費用）と、待ち・見直しの手の割合。複数を渡すと横に並ぶ |
| `llm-compare.mjs`（`npm run llm:compare`） | 同じ指示文で CLI と API を同じ回数（既定 20）ずつ呼び、時間・費用・キャッシュ・読めない返事を比べる。先に費用の見込みを出す（`--plan` は呼ばない）。`--from <試行>` で記録から実走と同じ長さの指示文を組み直す。`--concurrency 1,5,20` は API を並列の数ごとに比べる |
| `judge-dev.mjs`（`npm run judge:dev`） | 評価役の確かめ。`--llm cli` で手元のコマンドを選べる。同じ設定で `--resume` を付けると答え合わせ済みの回を飛ばし、失敗した判定から続ける。`fixtures/judge-dev/` の小さな職場（画面なし。メール・共有フォルダー・声）を本物の AI で流し（記録は `runs/judge-dev/` に残して使い回す）、判定して答え合わせをする。起きた仕込み・拾った数・逃し・余計・まとめすぎ・分けすぎ・費用を出す。`--split held` は直し終えてから測る半分、`--repeat 3` で同じ記録の判定のばらつき |
| `reread-stats.mjs <run>...` | 同じメール・ファイルの読み直しの数（作業記憶が足りない目安） |
| `probe-refs.mjs <out> [待ち秒] [N] [LLM 想定ms]` | LLM を使わずに、古い ref の押せる率を「探し直しなし / あり」で比べる（Driver の診断） |
| `profile-check.mjs` | isolated と inherit で、Actor の LLM に入る外の文脈（トークン）を比べる |
| `standin-check.mjs` | AI の代役の差し替えと中継を、Actor を走らせずに確かめる（画面の表示・返事・事前設定） |
| `mcp-check.mjs [A] [B] [--run-scripted id]` | MCP の公式クライアントから `worldsim mcp` につないで、道具を呼んで確かめる |

### Studio（`worldsim studio`、Phase 2a）

Run Artifact を**読んで描く**だけの Web UI。エンジン・Judge には手を入れていない。描く元は [`artifact-schema.md`](artifact-schema.md) に書いたファイルだけ。

```bash
npm run build
node dist/src/cli.js studio [--port 4871] [--runs-dir runs]   # 出た URL（?token=…）を Chrome で開く。トークンは起動のたびに変わる
```

| 場所 | 中身 |
|---|---|
| `src/studio.ts` | HTTP サーバー（依存なし）。`serveStudio({port, root, runsDir, worldsDir, scenariosDir, token})` が `{url, origin, token, port, close()}` を返す |
| `src/studio-jobs.ts` | 起こした処理の管理: 進み・残りの見込み・止め方・後始末・開き直したときの引き取り |
| `src/studio-intake.ts` | 資料から職場を作る取り込みの API（受け取る・用意・読む・直す）。中身は `src/intake-store.ts`・`src/intake.ts` の関数に任せる |
| `studio/` | `index.html`・`studio.css`・`studio.js`・`intake.js`（資料を入れる所から職場を直す所までと、道・足。`studio.js` から部品を受け取る）。tsc の外。サーバーがディスクから返す（直したらリロードだけ） |
| `scripts/ui-smoke.mjs` | Playwright の smoke（試験用データで 3 画面を一通り操作。Dark / Light） |
| `scripts/check-studio-css.mjs` | CSS の規則の検査（`border`・グラデーション・色付き `rgba`・丸い点・未定義トークン） |
| `test/studio.test.ts` / `test/studio-fixture.ts` | API の試験と、試験用の Run Artifact（`fx-a`・`fx-b`。2b 用に `addPhase2bFixture` が `fx-cp`・`fx-br`・`fx-gui` を足す）。課題の見本は `test/issues-fixture.ts`（`fx-issues`） |
| `test/studio-intake.test.ts` / `test/intake-ai.ts` | 取り込みの API の試験と、決まった返事をする偽の Claude API（smoke も使う） |
| `test/studio-days.test.ts` | いくつかの 1 日を動かす → 続けて分析 → 足す・止める・開き直すを、API だけで通す試験 |
| `test/studio-phase2b.test.ts` | 2b の API の試験（親子の目録・`restore_check` の既知の欄だけ・**`checkpoints/` の中身をどの経路でも配らない**こと） |

**画面**（上のタブ Studio / Analyze / Compare。右下の Inspector は、手なら Screen・Detail・JSONL、課題なら 根拠・Detail・JSONL、資料から作った職場なら 元の文・YAML）。分析の済んだ Run は Analyze から開く

- Studio: 横軸は仮想時刻。行は Environment（Scenario の Event）と Actor ごと。クリップは 1 手か 1 つの Event。エラー・警告は丸い点ではなく線画アイコンの色で出す（`facts.jsonl` の `ok:false`・`http_error`・`limit_exceeded` と、Judge の所見の重さ）。試行 #1..#N の切り替え・再生・前後の手への移動
- Studio の 1 日: 人の時間が記録にある手は、かかった長さで描く。分析に `days` があれば、行に手の記号（読む・書く・書き写す…）・疲れの線・休み・割り込み・締め切りを足す。人から人への連絡は行の間の線で、相手が最後まで開かず、返事もしていない連絡（`seen` が `null`）は手前で止まる。開かずに返事をした連絡と、見たかどうかが記録に無い連絡（`seen` の欄が無い）は、印も時刻も付けずに相手まで届く線にする。課題の根拠の絵も同じ。疲れの線の高さはどの Run でも同じ目盛り（1 倍〜1.4 倍、1.2 倍から色を替える）
- 道と足（`intake.js`、2026-12-30）: 上の道は資料 › 言えること › 職場を直す › 1 日の動き › 課題。下の帯と仕事の一覧に日付・曜日と時刻を出す。「入れていない仕事」は残りがある時だけ出し、一覧の見出しから 1 日を足す。未実行の日があれば青い Run を足に残し、「課題を探す」は灰色で並べる。同じ日を何回か動かした時は一番手前で止まった回を出す。実行中は Environment の行にこれから届く連絡の時刻と名前を並べ、段数に合わせて行を広げる。途中で止まると帯に時刻と未着数（`metrics.cut`）、時間軸に理由と届いていない連絡を出す。課題の一覧では足を道の右か最下段へ移す。右上には別の Run の「止める」だけを出す
- いくつかの 1 日: 帯は 1 日に 1 本で、押すとその 1 日に替わる。`Run` は、まだ動かしていない日・止まった日・失敗した日をまとめて流し、続けて課題を探す（`days`・`analyze`）。動かした日が今の職場のままなら、同じ Run に足す（`add_to`）。直した後や止めた Run には足せないので、全部の日を新しい Run にする。流している間は、日ごとの今の時刻・残りの見込み（`left_ms`）・分析の進みと「止める」が足に出て、見つけ終えると一覧が開く。仕事の一覧では 1 日に入れていない仕事を 6 件まで選べる。上限でだけ「選んだ 6 / 6」と出す
- 資料を入れる: Worlds の `＋` か、記録が 1 つも無いときの最初の画面。ファイル・フォルダーを選ぶか、画面に落とす。件数・字数と、送り先の付いたボタン（「Claude に送って読み取る」）を足に出し、押すまで AI へは送らない。読めない資料と受け取れなかった資料は、理由を付けて一覧の上に出す
- 読み取り: 資料ごとの進みと、言えることが増えていく。「止める」と「続きから読み取る」（読み終えた資料は送り直さない）。Studio を開き直しても続きが分かる
- 職場: 人・連絡・留守を 1 日の図に置く。時刻の無い仕事は、時刻の軸の外に名前だけを置く。どの物にも、事実・推測・不明・確かめた（人が直した）の印が付き、押すと元の文が出る。上に出す推測は、効きそうな 3 つまで。人が直した職場は、作り直しで上書きしない。
- Analyze: 課題（`analysis.json` の `issues`）を、記録の順のまま 1 つの一覧に出す（種類・題・人・仕事・大きさ）。種類で絞れる。「聞くこと」は課題ごとに、誰に何を聞くかを並べる。聞く相手で絞れて、まとめてコピーできる（同じ人への同じ問いは 1 回だけ）。大きさは、いつも「印・何の数かの 1 語・数」の順（`sizeHtml`）。起きた回数は、動かした回を 1 つずつ面にして並べ、「同じ 1 日を 3 回中 2 回」と言う（1 日が複数ある Run では、その 1 日を動かした回数。違う 1 日を 1 回ずつ動かした Run では「日」で数える）。根拠の「無い」（送っていない連絡・使っていない物。`lacks`）は、書類の枠の外に「A → B 連絡なし」のように出し、書類の文には混ぜない。`lacks` の無い前の分析では、書類の文のまま出す。同じ言い方を `analysis.md` にも書く（`src/core/human.ts` の `lackText`）。行を押すと根拠と次に聞くことが引き出しに出て、「Studio で開く」で関わる手をたどれる。困っている人と聞く相手は、名前の前の印と言葉で分け（`ROLE`）、問いには元の課題の番号と種類の印を付ける。起きた回の番号は Detail、数の枠は一覧の下（値の無い枠は出さない）。資料から作った職場の Run では、課題を見つけた所（動かして・両方・資料に・よそで。`seen`）の印と絞り込み、推測の上に立っている印（`guess`）が付き、開くと元の文（`paper`）が出る。畳んでおく物（`folded`）は `+N` の 1 行にまとめる。これらの欄が無い分析では、どれも出さない。分析を読み込む間は、一覧の返事にある課題の数（`issues`）だけ行の仮の形を出す（数が無ければ 6 行）。読み込めなければ、自動では取り直さずに「もう一度」を出す。digest と `.spec.ts` は Export で見る
- 止める: 流している間、`Run` は同じ場所で「止める」になる。止めた所までの記録は Run として残り、一覧に印が付く。時間軸は予定の終わりまで描き、時刻の線と再生は記録のある所まで
- 根拠の絵は `Evidence` の種類ごとに 1 つ（`studio.js` の `FIG`）: `docs` 書類から書類へ写る値（引用は折り返して全部出し、決め手の言葉 `words` だけを濃くする。矢印の分は、どれも右上の大きさに入っている量（`of`）のときだけ、右上と同じ言葉で出す。書いた人が困っている人と別なら、書いた物の上に名前を出す）、`messages` 人から人への連絡（送った時刻と見た時刻は、1 本の線の両端）、`day` 1 日の線（割り込みの課題では、数えた位置 `counted` に印を置く。締め切りが重なる課題では、締め切りの線に仕事の名前を集める。名前は `span.cases` の最後の行）、`rule` 決まりの文と割れる場面、`screen` 写真。席を立つ課題は、立った回（`counted`）の全部を 1 日の線に置く（`trips`）。右上は、一覧と同じ数にする。`counted` や `of` が無い前の分析では、その印や分を出さない。根拠の形が無い課題（`evidence` が `null`）では、関わった手を時刻の順に並べる。動きは開いた時に 1 回だけで、`prefers-reduced-motion` では動かさない
- Compare: Run A・B を選ぶ。手間と疲れ（`compare.json` の `burden`）は、重い方へ傾く天秤・効いた順の理由（押すと中身）・数えた量の表で出す（差が言えないときと、AI で見比べていないときは水平）。同じ人の 1 日を A と B で上下に並べる。その下に、目標と指標、課題ごとの回数と判定を表示する。回数は「4 回中 1 回（3 回は場面まで進まず）」と書き、起きた割合の差（pt）は前も後も全部の回がその場面まで進んだときだけ出す（`compare.md`・`digest.md` も同じ）。比較が無ければ `--match cause` で作り、課題の判定には「課題を見直して判定する」から AI を使う。
- Run: World × Scenario × N（1〜5）× `scripted` / `claude`（鍵があれば API）で `worldsim run` を起動する。記録ができ始めたらその Run を開き、増えた分を描き足す。動かせない間（World か Scenario を選んでいない・analyze などが走っている）は押せない。Run の左の時間は、最後まで流れた同じ World・LLM・試行回数の Run の実時間の真ん中の値（同じ Scenario の Run があれば、それだけから）で、無ければ出さない。設定は次に流すもので、見ている結果の条件ではないので、Analyze と Compare には出さず、`Run` を押すと開く窓に出す。左の一覧の選ばれた色は、見ている Run の World と Scenario（一覧に無ければ、どれも選ばない）か、自分で選んだもの。Export: Friction Digest・`.spec.ts`・Compare の差分をコピー

**分岐・Checkpoint・デスクトップ（Phase 2b、[`artifact-schema.md`](artifact-schema.md) §8）**

- Runs 一覧: 分岐の Run（`run_meta.branch`）は親の下に 1 段下げて並び（最大 3 段）、分岐の線画アイコンと `@<分岐の仮想時刻>` が付く。ヘッダーは `<run> ← <親> @<時刻>`
- 分岐の Run の Environment の左端に「分岐 ← 親」のクリップ。Detail に Branch・親を開くボタン・Scenario の Event（足した / 使わなかった。理由つき）・Restore・Restore check（`restore_check.json`）
- 親の Run の Environment に Checkpoint の旗（`checkpoint_taken` / `checkpoint_missed`）。Detail に目録の要約（`run_meta.checkpoints[]`）と、そこから分かれた Run の一覧。今の `fired_events` / `pending_events` はどちらも id の配列だが、古い Run では `fired_events` が件数（数）で入るので、どちらも読む
- `gui_*` の手はブラウザーの手と同じクリップ・同じ Screen / Detail / JSONL（`action_result` の `kind: desktop` の `rtt`・`error_code`・`error_detail`、`screenshot` の `windows[]`）。Actor の行は、失敗があれば警告の印、ホバーに `GUI n` と `metrics.desktop_ops`
- **`checkpoints/` の中身（`state.json`・`secret.json`・`volumes/`）は配らない**。Studio が読むのは run_meta・facts・actors・metrics・judge・scenario・resolved_world・`restore_check.json`（既知の欄だけ）・`screenshots/` の画像（名前の正規表現あり）の許可リストで、`checkpoints/` には触れない。`checkpoint_dir` は相対パスの表示だけ。index は `branch`・`checkpoints`（数）・`desktop_ops`（数）・`stopped`・`wall_ms`（最後まで流れた Run の実時間）・`llm`（`scripted`、いま `claude` を選ぶと使うものと同じなら `claude`、ほかは記録の名前）を足し、試行の応答は `restore_check` と `messages`（人から人への連絡と、相手が見た時刻。`trace.ts` から。最後まで開かず、返事もしていなければ `seen` は `null`。開かずに返事をした連絡と、見たかどうかが記録に無い連絡には `seen` を入れない。`null` と言う判断は課題と同じ `work-flow.ts` の `unopened`。書きかけの行は読み飛ばし、組み立てられなければ空。流し終わっていない試行では、見たと分かっている連絡だけを出す）を足す。Run の応答の `people` は社員の id・名前・役割

**事実 → 行・手の対応**（`studio.js`）: `action_result`・`screenshot` は `actor`+`step` の手に付く。`mail_received`・`actor_step_cap` は、その Actor の `t` 以前で最後の手に付ける。Actor のない `event_fired`・`stop_condition_met`・`limit_exceeded`・`run_error` は Environment の行。`by: "event:<id>"` の事実は、その Event のクリップに付く。Judge の所見は `cluster.members[{trial,index}]` → `judge.trials[trial-1].findings[index]` で根拠に辿る。

**API**（全部 `x-studio-token` ヘッダーか `?token=`）

| 読む（GET） | 書く（POST） |
|---|---|
| `/api/index`・`/api/def/{world\|scenario}/<id>`・`/api/run/<id>`・`/api/run/<id>/trial/<n>`・`/api/run/<id>/trial/<n>/shot/<name>`・`/api/compare/<a>/<b>[?match=title\|llm]`・`/api/jobs`・`/api/job/<id>`・`/api/intake/<名前>`・`/api/intake/<名前>/text/<資料の id>`・`/api/intake/<名前>/yaml[?day=N]` | `/api/run`（World と Scenario か、`{intake, days[], n, analyze?, add_to?}`。1 日だけなら `day` でもよい）・`/api/analyze`・`/api/compare`・`/api/intake/<名前>/start`・`/api/intake/<名前>/add`（`{jobs[]}`。まだ動かしていない仕事で 1 日を足す）（どれも CLI を子として起こす。同時に動かすのは 1 本。ログは `runs/<名前>.log`）・`/api/job/<id>/stop`（比較のほかは全部）・`/api/intake`（置き場を作る）・`/api/intake/<名前>/file?path=<相対の名前>`（本文はファイルそのまま）・`/api/intake/<名前>/{remove,prepare,source,claim,value,confirm}` |

**いくつかの 1 日**: `days` は 1 つの Run に並び、試行の `day` でどの 1 日かが分かる。`analyze: true` なら、同じ子の処理が Run の後に続けて分析し、job の `kind` が `run` から `analyze` に替わる（画面を閉じても続く）。1 日でも動けば続け、人が止めたとき・全部が失敗したときは続けない。`add_to` は、その Run が今の職場（1 日の中身と人の仕事）を最後まで動かしたものなら、後ろに足す。違えば 409（`run-days.ts` の `sameWorkplace`。`intake --add` も同じ判断）。1 日ごとの `edited_at`（最後に直した）と `ran_at`（最後に動かした）を比べると、直した後にまだ動かしていない 1 日が分かる。

**進みと残り**: 進みは、子の処理が書く `progress.json` と試行の記録から読む。`left_ms` は一覧が出るまでの見込みで、Run の分は世界の中の時刻の進み（1 割を過ぎてから）、分析の分は前の分析の `wall_ms` から出す。どちらかの材料が無ければ `null`。

**開き直し**: サーバーを閉じても、子の処理は続く。開き直したサーバーは、Studio が起こして動いている処理を `progress.json` から見つけて引き取る。引き取った処理には IPC で合図を送れないので、止めるときは処理を木ごと終わらせ、後始末をする。サーバーと一緒に落ちた職場の Run には、開いたときに「止めた」の印を付ける（足している途中なら、足す前に戻す）。

**止め方**: Studio は子の CLI に IPC で `stop` を送る（Windows では signal が子に届かない）。CLI はそれを `AbortSignal` にして、AI の呼び出し・Docker の立ち上げ・試行の繰り返しへ渡す。AI の呼び出しと、イメージの用意・`compose up` は、下で動く処理ごとその場で終わらせる。流している途中なら、いまの 1 手が終わった所で止まり、証跡を取り出して世界を片付け、`stop_reason: aborted` と `summary.json` の `stopped` を書く。片付けが済むまで job の `status` は `running`（`stopping: true`）、済むと `stopped`。読み取りも同じ合図で止まり、読み終えた資料までが置き場に残る。分析も同じ合図で止まり、その回の `judge.json`・`analysis.json` は書かない（前の分析があれば、そのまま残る）。この 2 つは、15 秒で終わらなければ、処理を木ごと終わらせる。Run が 120 秒で終わらなければ、処理を木ごと終わらせ、その Run の Compose の project に残ったコンテナ・ネットワーク・ボリュームを消す。

**守り**: 127.0.0.1 だけで待つ。画面（HTML・CSS・JS）はトークン無しで返り、`/api/*` は起動ごとの乱数のトークン（`timingSafeEqual`）が要る。Host が 127.0.0.1 / localhost 以外は 403（DNS リバインディング対策）。POST は別オリジンなら 403。ID は `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`、本文は 64KB まで。ファイルを受け取る口（`/file`）だけは、1 つ 50MB・取り込み 1 つで 200MB・500 件までを、メモリにためずに書く。名前は相対のものだけを受け、`..`・絶対パス・ドライブ・点で始まる名前・Windows で使えない名前は 400。書く先は `.worldsim/intake/<名前>/input/` の中だけで、コマンドで作った取り込みの元のフォルダーには書かない（409）。応答に、この PC のパスは入れない。`studio/` の外・隠しファイルは返さない。

## 5. 新しい World を足すとき

Docker で動く Web アプリは、コードを足さずに YAML だけで載せられる。見本は `worlds/redmine_office.yaml`（公開の compose を取り込む）と `worlds/control_office.yaml`（手元の Dockerfile からビルドする）。

### 1. アプリを載せる（`worlds/<name>.yaml` の `services`）

コンテナの環境の World には、アプリ（`kind: app` か `pleiad`）と、メール（`mailpit`）と、共有フォルダー（`shared_folder`）が要る。

```yaml
name: my_office
infrastructure:
  services:
    tracker:                              # この id が世界の中のホスト名。画面は http://tracker:3000/
      kind: app
      description: 社内の困りごと窓口（ブラウザーで使う課題管理）   # 評価役に渡す説明の 1 行
      compose: ../my-app/compose.yaml     # 手元にある compose のファイル。無ければ containers に直接書く
      web:
        container: redmine                # 画面を出すコンテナ（1 つしかなければ省ける）
        port: 3000                        # コンテナの中で待っているポート
        path: /                           # 人が最初に開くパス。端末で開くと画面が出ること（出なければ人物を動かす前に止まる）
        ready:                            # 立ち上がって使える状態か（省くと path が 200 で開けるまで）
          path: /login                    # 開くパス（省くと web.path）
          status: [200]                   # 期待する HTTP ステータス。数値 1 つでもよい
          text: Redmine                   # 本文にこの文字が出るまで待つ
          timeout: 300                    # 待つ上限（秒）
        busy:                             # 裏で時間のかかる処理をするアプリだけに書く（下の「裏で処理をするアプリ」）
          command: [pgrep, -f, make-report] # コンテナの中で動かす。終了コード 0 なら処理中
    mailpit: {kind: mailpit}
    shared: {kind: shared_folder, files: []}
```

compose が無いときは、同じ書き方を `containers` に書く（`dir` は相対パスの基準で、省くと World のフォルダー）。公開のイメージは `image`、手元の Dockerfile は `build`（`context`・`dockerfile`・`args`・`target`・`ref`。`ref` を書くと、作業中のファイルではなく git のその版から作る）。

```yaml
      dir: ../my-app
      containers:
        web: {build: ., environment: {PORT: "8080"}, depends_on: {db: {condition: service_healthy}}}
        db:  {image: postgres:17-alpine, environment: {POSTGRES_PASSWORD: example}, volumes: [dbdata:/var/lib/postgresql/data]}
```

**compose の取り込み**

- 使う項目: `image`・`build`・`command`・`entrypoint`・`environment`・`env_file`・`volumes`・`tmpfs`・`healthcheck`・`depends_on`・`user`・`working_dir`・`shm_size`・`init`・`restart`・`mem_limit`。`ports`・`networks`・`container_name` などは使わないだけ。`profiles` の付いた service は立てない。
- `${VAR}` は、`vars` と compose の隣の `.env` だけから入れる（ホストの環境変数は使わない。鍵が世界の中に入らないように）。
- 断る指定（始める前に誤りになる）: `privileged`・`cap_add`・`devices`・`network_mode`・`extra_hosts`・`pid`・`security_opt` などの隔離を緩めるもの、Docker のソケット、ホストのフォルダーへの書き込み（`:ro` でアプリのフォルダーの中を読むのはよい）、`driver_opts` などを持つボリューム、アプリのフォルダーの外の `build.context`。

**世界に合わせて直す所**は、`containers` に書くと取り込んだものに重なる（`environment` はキーごと、`volumes` は置き場ごと。`null` はそのコンテナを立てない）。よく直すのは次の 3 つ。

- アプリが持つ「自分の URL」の設定を `http://<サービスの id>:<ポート>/` にする。
- メールの送り先を、ホスト `mailpit`（サービスの id）・ポート 1025 の SMTP にする（認証は何でも通る）。宛先の人物に届くと、その人が起きる。
- インターネットの外の物（外部の認証・地図・更新の確認など）に頼る機能は切る。世界の中からは届かない。

世界の中だけで使う設定ファイルは、読み取り専用で mount して、起動の前に写すと足せる（見本の `entrypoint`）。

### 2. 始めの状態・版・権限

```yaml
      seed:                               # 起こす前に、名前付きボリュームへ置くファイル（分岐では置かない）
        - from: files/redmine-past        # World のフォルダーの中のファイルかフォルダー
          to: /usr/src/redmine/files/inbox # containers に書いたボリュームの中。フォルダーは中身を置く
          mtime: 2026-10-01T09:00:00+09:00 # 省くと元のファイルの日時
          owner: "999:999"                # 省くと置き場の持ち主
      setup:                              # 立ち上がった後に 1 回だけ流す（分岐では流さない。中身は控えに入る）
        - {exec: [bin/rails, runner, /worldsim/seed.rb], user: redmine}
        - {http: {method: POST, path: /api/setup, json: {admin: admin}, expect: [200, 201]}}
      permissions:                        # permission_change で与える・外す
        edit-issues:
          grant:  [{exec: [bin/rails, runner, /worldsim/role.rb, add,    "{{actor.mail}}"]}]
          revoke: [{exec: [bin/rails, runner, /worldsim/role.rb, remove, "{{actor.mail}}"]}]
      versions:                           # app_version で入れ替える版。始めの版（initial）に重ねる
        "7.0":
          containers: {redmine: {image: "redmine:7.0"}}
          setup: []                       # 入れ替えた後に流す（データの移行など）
```

`web.ready` のパスが案内先と同じときは、ブラウザーで移動した先の状態コードと画面の文字を確かめる。別のパスなら、転送を追わずに HTTP の状態コードと応答本文を確かめる（例 `{path: /health, status: 204}`）。この場合も、人物を動かす前に案内先の画面が開くことを確かめる。待つ上限は判定ごとに既定で 180 秒。

**裏で処理をするアプリ（`web.busy`）**。世界の時計は、人が待つと次の予定まで一度に飛ぶ。アプリの裏の処理（帳票の作成・取り込み・AI の返事など）は本物の時間でしか進まないので、そのままでは「10 分待つ」と言っても処理は 1 秒しか進まない。`web.busy` を書くと、処理中の間だけ、世界の時計を本物の時間に合わせて進める。書かないアプリの進め方は変わらない。

| 項目 | 中身 |
|---|---|
| `command` | 処理中かを答えるコマンド。シェルは通さない。終了コード 0 なら処理中、ほかは処理中でない（`pgrep` の答え方と同じ）。処理中は約 2 秒ごと、ほかは時計が進むたびに動かすので、すぐ終わる物にする。人物を動かす前に 1 度動かし、コマンドが無いなどで始められなければ（125〜127）、誤りで止まる |
| `in` | 動かすコンテナ（省くと画面のコンテナ） |
| `timeout` | 1 続きの処理を待つ上限。本物の秒で 10〜3600、省くと 900。越えたら facts に `busy_wait_limit` を残し、その処理が終わるまでは待たずに時計を進める。評価役にも、模擬の都合として伝える |

- 待っている（`wait`）人は、開いているそのアプリの画面で、押せる物か見出しが変わったら起きる。数えている秒など、文の中だけの変化では起きない。続けて起こす間は 30 秒・1 分・2 分・4 分と空け、本人が画面を操作したら最初に戻す。処理が終わったら必ず起こす。
- 待った時間は実時間にも入る。長い処理を待つ Scenario は、`limits.max_wall_minutes`（既定 45）も延ばす。
- 向かないもの: 処理中かをコマンドで答えられないアプリ。処理の途中で取った Checkpoint には、動いていた処理は残らない（残るのはボリュームの中身だけ）。

`seed` は、アプリを起こす前にボリュームへ置く始めの中身（過去の記録・添付ファイルなど）。`from` は World のフォルダーの中だけで、シンボリックリンクは使えない。`to` は `containers` に書いた名前付きボリュームの中にする（イメージが `VOLUME` を宣言しているだけでは足りない）。ファイルは `to` の名前で置き、`to` の末尾が `/` ならその中に元の名前で置く。`in` で画面以外のコンテナのボリュームにも置ける。

`setup` には、利用者のアカウント・最初のデータ・「自分の URL」など、管理者が前もって済ませておくことを書く。最初のデータは、アプリ自身の処理（API・画面・付属のコマンド）で入れる。データベースに直接書くと、アプリが埋めるはずの項目（更新日時など）が空のまま画面に出て、アプリの不具合に見える。`exec` は画面のコンテナで動く（`in` で別のコンテナ）。`http` は世界の中の Workstation からアプリへ呼ぶ。権限の手では `{{actor.id}}`・`{{actor.name}}`・`{{actor.mail}}` が使える。起動のたびに変わるトークンを持つアプリ（Pleiad）の準備では `{{token}}` が使える。

`kind: pleiad` は、`repo` / `ref` の版からビルドする。`seed`・`setup`・`ready` は `kind: app` と同じ書き方で、`ready` を省くとトークン付きの画面が 200 で開けるまで待つ。`versions` は `{名前: {ref?, env?}}`。

### 3. 人と出来事

1. `workstations`（`mail`）と `actors` と `topology` を書く。Actor の `role` `goal` `constraints` `initial_knowledge` は、その人が普通に知っていること・守ることだけにする（ログインの ID とパスワードは `initial_knowledge` か、Scenario のメールで渡す）。**起きてほしい摩擦・逃げ道は書かない**。
2. `scenarios/<name>.yaml` に Events・`goals`（目的を果たしたかを見る名前つきの条件）・StopCondition・`limits` を書く。時刻 `at` か条件 `when`（`message_exists` / `mail_exists` / `new_files`、`all` / `any`。人どうしの確認・報告は、手段を問わない `message_exists` で書く）。メール本文では `{{service.<id>.url}}` でアプリの URL を渡せる。途中の変化は `app_version`（`service`・`ref`）と `permission_change`（`actor`・`grant`・`revoke`）。

3. 仕事そのものに時間がかかる場合は World の直下に `work_time` を書く。例えば、備品申請の送信後に担当者が 25 分かけて書類を仕上げると、その後の報告も 25 分遅くなる。

```yaml
work_time:
  - name: 備品申請書を仕上げる
    when: { new_files: { dir: /mnt/shared/.control-app } }
    minutes: 25
  - name: 打ち合わせ
    when: { message_exists: { from: endo@example.test, to: mori@example.test, body_contains: ["打ち合わせ"] } }
    people: [endo, mori]
    minutes: 40
```

`when` は目標と同じ条件。本人の操作で新しく一致したときに各項目を 1 手につき 1 回、書いた順に適用する。同じファイルの上書きは数えない。本人と `people` に指定した人（欠勤中を除く）は、全員の操作が終わってから指定の分数だけ一緒に働く。届いた連絡は仕事の後に確認する。停止条件と同時に始まった仕事も完了時間に含み、先に `stop.at` に達したら未完了で終わる。

### 4. 確かめる

```bash
node dist/src/cli.js validate --world worlds/my_office.yaml --scenario scenarios/my_task.yaml --out runs/check   # Docker は使わない
node dist/src/cli.js infra --world worlds/my_office.yaml --out runs/check-infra                                # 立てて準備まで流し、外に出られないことを見る
node dist/src/cli.js run --world worlds/my_office.yaml --scenario scenarios/my_task.yaml --out runs/first --model haiku --max-run-cost-usd 1
```

YAML で書けない形のアプリ（起動ログのトークンが URL に要る Pleiad のようなもの）は、`src/parts/` に種類を足して `AppSpec` にする。

## 6. Phase 2b: Checkpoint と分岐、デスクトップの GUI

### 6.1 Checkpoint と分岐（`src/checkpoint.ts`）

「Checkpoint = ある時刻の世界の状態 = ただの新しい初期状態」。World・Scenario の定義には層を足していない。分岐は Run の指定（`--from`）で、`World@t` を初期状態にして、Scenario の t 以降の Event を流す。

```
取る（run.ts の atRest フック。仮想時計が進む直前、誰の手も実行していない瞬間だけ）
  1. engine.snapshot()        仮想時計・Actor ごとの next_at と待ち・未発火のイベント・同時刻に動く順（actor_order）
  2. docker pause             全コンテナを止める（frozen_ms はこの間の時間）
  3. tar.gz                   名前付きボリュームごと（helper コンテナ、:ro）。sha256 を manifest に書く
  4. 読み取り専用の観測       ボリュームごとのファイルの数と中身のまとめの sha256、共有フォルダーのファイル sha256、メールの件数
  5. docker unpause
  6. state.json               Actor の記憶（履歴・読んだメール・メモ・待ち・読んだものの控え・受動 Actor の対応中・欠勤の控え・取りかかっている手・もう見た行）、ブラウザー（storageState と開いていた URL）、親の通算
  → <out>/checkpoints/<id>/   manifest.json・state.json・secret.json・resolved_world.json・scenario.json・volumes/*.tar.gz

戻す（run.ts / infra.ts、--from のとき）
  1. compose create           ボリュームを作る（コンテナは起動しない）
  2. tar.gz を展開            sha256 を検証。起動の前に読み取り専用で観測し直し、manifest の observed と突き合わせる
  3. up --wait                取った時のアプリの版で立てる。トークンは secret.json の値で固定（メールの URL・Cookie がそのまま有効）。準備（setup）は流さない
  4. 起動後の突き合わせ       メール件数（API）・Workstation から見た共有フォルダー・Actor のダイジェスト・仮想時計・次に動ける時刻
  5. ブラウザー               各 Workstation で storageState を戻し、開いていた URL を開き直す
  6. Engine                   addActor(…, restore) で Actor の状態を戻し、planBranchEvents の Event だけを積む
  → restore_check.json（突き合わせの全項目）。1 つでも違えば ok: false、facts に branch_restored
```

- 取る: `--checkpoint-at 09:30` / `--checkpoint-on <event-id>[:before|:after]`（複数可）、`--checkpoint-stop`（取り終えたら Run を止める）
- 戻す: `worldsim run --from <run>/<trial>/checkpoints/<id> [--scenario <別の Scenario>] --out runs/<id> [--runs N]`
- 分岐の Run の記録は `run_meta.branch`（親の Run・Checkpoint の id・分岐の時刻・足した Event・流さなかった Event）。形は [`artifact-schema.md` §8](artifact-schema.md)
- 2 つの分岐を `compare` するには `--runs N`（`trial-NN/` の並び）で流し、`analyze` してから比べる（`compare` は Run のフォルダー（`analysis.json`）だけを受ける）
- `checkpoints/` には、アプリのトークン、アプリのデータ、メール本文（トークン付きの URL を含む）が入っている。**共有・commit しない**

### 6.2 デスクトップ付き Workstation（`kind: desktop`）

World の Workstation に `kind: desktop` を書くと、browser 型（既定）の上に Xvfb（1280×800）・openbox・LibreOffice（Calc・Writer）・AT-SPI（`atspi_dump.py`）・xdotool・wmctrl を足したイメージ（`workstation/Dockerfile.desktop`、`worldsim/workstation-desktop:<ハッシュ>`）で動く。browser 型は軽いまま。1 つの World に両方の型を混ぜられる（`worlds/pleiad_team_desktop.yaml`: 田中さんが desktop、佐藤さんが browser）。

- 起動: `desktop-session.sh`（Xvfb + openbox + dbus + AT-SPI）を Workstation の中で動かし続け、制御は browser 型と同じ `docker exec` の RPC（`gui.*`）
- 手（`actions.ts`）: `gui_open {target}`（アプリ・ファイルを開く）・`gui_windows`・`gui_look {query?, max_nodes?}`（AT-SPI の要約。`query` は名前の絞り込みか、Calc のセル範囲 `A1:H20`）・`gui_click {ref}`・`gui_type {text}`・`gui_key {key}`・`gui_save`・`gui_shot`
- ref（`a1`…）は直近の `gui_look` の間だけ有効。Calc のセルは AT-SPI の表の子を全件たどらず、範囲を指定して読む（全件をたどると、表が大きいときに終わらない）
- 画面の写真はブラウザーの手と同じ `screenshots/NNN-<actor>.jpg`。共有フォルダーの変更は、ブラウザー・GUI のどちらで起きても `file_created` / `file_modified`（GUI は `via: "gui"`）として facts に残る
- 指標: `metrics.json` の `desktop_ops`（GUI 操作の成功率・失敗コード別・手の種類別）。`digest.md` にも 1 行
- xdotool の注意: `mousemove --sync` は、ポインターが既にその座標にあると動きの完了を待ち続けて失敗する。クリックは `--sync` を付けず、短い待ちを挟んで押す

### 6.3 確かめのスクリプト

| スクリプト | 用途 |
|---|---|
| `scripts/gui-probe.mjs [--keep] [--reuse] [--out dir]` | LLM を使わずに GUI を scripted で操作する（`.ods` を開く → セルを直す → 保存 → ファイルの中身を zip で読んで確かめる → 「名前を付けて保存」の手前の窓で、知らせ・後ろの窓に番号が無いこと・キーが手前の窓に届くことを確かめる。19 項目）。終了コードは全項目が通れば 0 |
| `scripts/screen-probe.mjs [--out dir]` | LLM を使わずに、本物の Pleiad の最初の画面（ようこそ画面）を開いて、手前の窓の見出し・後ろの画面に番号が無いこと・見出しに答えの言葉が無いこと・使えないボタンの返事（`DISABLED`）・Escape の返事を確かめる。`screen_probe.json` と `snapshots/` を書く |
| `scripts/make-ods.py` | `worlds/files/supplies_october.ods`（GUI の題材の表計算）を作り直す |

```bash
# デスクトップの World（初回はイメージのビルドが 1 分ほど）
node dist/src/cli.js run --world worlds/pleiad_team_desktop.yaml --scenario scenarios/spreadsheet_task.yaml --out runs/gui --runs 3 --concurrency 2

# Checkpoint を取る → 分岐する
node dist/src/cli.js run --world worlds/pleiad_team.yaml --scenario scenarios/first_task.yaml --out runs/cp-a --checkpoint-on work-request --checkpoint-stop
node dist/src/cli.js run --from runs/cp-a/checkpoints/ev-work-request-after --out runs/branch-a --runs 2
node dist/src/cli.js run --from runs/cp-a/checkpoints/ev-work-request-after --scenario scenarios/first_task_branch_preconfig.yaml --out runs/branch-b --runs 2
node dist/src/cli.js analyze runs/branch-a --specs none
node dist/src/cli.js analyze runs/branch-b --specs none
node dist/src/cli.js compare runs/branch-a runs/branch-b
```
