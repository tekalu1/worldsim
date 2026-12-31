# WorldSim

**アプリや仕事の手順を変える前に、AI の社員が働く模擬の職場で試し、止まる所を見つけて、直して、良くなったかを確かめるまでを、人を集めずに回せる。**

*WorldSim puts LLM-driven coworkers in a simulated workplace and lets them do real work in your app, so you can try a change, find where people would get stuck, fix it, and check that it got better — before you roll it out. Early stage; the documentation is in Japanese for now.*

> **開発の途中です。** 見つけたつまずきは候補として扱い、直すかどうかは記録と画面を見て決めてください。形や使い方は予告なく変わります。今できることと、まだのことは下の「今の状態」にあります。

## はじめ方

### 1. 経費の申請が止まる理由を見る（無料）

Git と Node.js 22.16 以降（npm 付き）を使う。Docker も鍵も不要。Windows ではコマンドプロンプトか PowerShell 7 で実行する。

```bash
git clone https://github.com/tekalu1/worldsim.git
cd worldsim && npm ci && npm run demo
```

端末の「見つかった困りごと」を見る。領収書をなくした **800 円の文房具代**は、500 円を超えると領収書番号が必要なため申請できない。台本で失敗した操作とアプリの返事を表示する。鍵があっても AI は呼ばない。

### 2. 同じ経費を Claude に任せる（有料）

以降は 1 の準備を済ませた `worldsim` フォルダーで実行する。環境変数 `WORLDSIM_ANTHROPIC_API_KEY` に Claude API の鍵を設定する。Docker は不要。

```bash
npm run demo -- --llm api --max-cost-usd 0.4 --max-run-cost-usd 0.6
```

社員が自分で行動を選び、評価役が記録から困りごとを探す。実測 3 回で 1 分 18 秒〜2 分 6 秒、1 回あたり約 $0.06〜0.12。指摘が 0 件でも未達の目標が残ることがある。社員に $0.40、評価込みで $0.60 に達すると次の呼び出しを止める。

### 3. Docker で Redmine の画面を操作する（鍵不要）

Docker と Compose v2 以降を使う。WSL で Docker Desktop を使う場合は、作業する Ubuntu との連携を有効にしておく。台本の社員がプロジェクターの故障を登録し、返事を部長に報告する。社員用イメージの作成は実測約 10 秒（ビルドキャッシュなし、ベースイメージ取得済み）。Redmine の初回はイメージの取得を含めて約 2 分 18 秒かかった。

```bash
npm run worldsim -- run --world worlds/redmine_office.yaml --scenario scenarios/redmine_ticket.yaml --out runs/redmine --llm scripted
```

**結果を画面で見る**には `npm run studio` を実行し、表示された URL を開く。経費は端末に出た `expense-…`、Redmine は `redmine` を選ぶ。ファイルで読むなら `runs/expense-…/trial-1/digest.md` と `runs/redmine/digest.md`。評価役の指摘は `runs/expense-…/digest.md` にある。[記録の読み方と共有時の注意](docs/artifact-schema.md)

### 4. 決まりの文書から、人が迷う所を探す

社内の決まりや手順の文書（Markdown・テキスト）を渡す。Docker は不要。Claude API の鍵（有料）か `claude` コマンドを使う。

```bash
npm run worldsim -- doubts <決まりの文書> --out runs/doubts
```

`runs/doubts/doubts.md` に、人が迷って聞きに来そうな文が上から並ぶ。上位 10 件には、迷う理由・読み方で結果が割れる場面・誰に何を聞けばよいかが付く。順位は、その文書の中だけのもの。

### 5. 職場の資料のフォルダーから、模擬の職場を作る

手順・決まり・メールの控え・一覧など、手元の資料（Markdown・テキスト・CSV・PDF・Word・Excel・メール（eml・mbox）・画像・文字起こし（vtt・srt））を 1 つのフォルダーに置いて渡す。Docker は不要。Claude API の鍵（有料）か `claude` コマンドを使う。**資料の中身は、その AI に送られる。** 始めるときに、件数・量・送り先が 1 行出る。

```bash
npm run worldsim -- intake examples/meeting-room
```

資料から模擬の職場を作り、AI の社員に 1 日働かせて、つまずきを並べる。変更を試すときは、作った職場の YAML を直して流し直し、前と比べる。一覧には「動かして」「資料に」「両方」「よそで」の印が付き、`runs/intake-meeting-room/digest.md` で元の文と起きた場面を読める。資料に無くて推測で置いた物は、何を推測したかと、現場で聞くことを出す。人や会社の名前は、職場を作るときに架空の物に替える。仕事の種類が多い資料は、始めに 3 日分だけを動かし、残りを「まだ動かしていない仕事」として並べる。`--add j7,j12` で選んで足すと、同じ一覧に合わさる。作った職場は `.worldsim/intake/meeting-room/` の YAML で、手で直して `worldsim run` で流し直せる。

## 核（VP）

機能を足す・削る・順番を決めるときは、下の目的のどれに効くかで決める。どれにも効かないものは作らない。

### 目的

1. **変更を出す前に、止まる所を見つける** — 変えたアプリや手順で AI の社員を働かせ、先へ進めない操作、手順の行き止まり、人どうしの行き違い、確認待ちを見つける。今の職場で起きている問題を言い当てることは、目的にしない（測った結果は「今の状態」）。
2. **新旧を比べる** — アプリや仕事の流れを変える前と後で、何が解消し、何が新しく起きたかが分かる。
3. **テストを自動にする** — 見つけた不具合を、そのまま自動テストにする。
4. **開発につなげる** — つまずきの記録を開発する AI に渡し、直して、もう一度確かめるところまで回す。

### 使われ方

- **検証の道具として** — アプリを作る人が、自分のアプリや業務の変更を、出す前に試す。
- **アプリの中の機能として** — 別のアプリに組み込み、そのアプリの利用者が「変えたらどうなるか」を試す。

### 前提

- 対象のアプリや業務を限らない。中核は、特定のアプリ・実行環境・AI の提供元に依存しない。
- OSS として公開する。

## 今の状態

| | 状態 |
|---|---|
| AI の社員がメール・共有フォルダー・ブラウザー・表計算ソフトで仕事をする | 動く |
| AI は Claude の API を直接呼ぶ（鍵が無ければ `claude` コマンド）。1 回の実行の費用に上限を付ける | 動く（GitHub Actions で、API を使って 5 本同時に流して確かめた） |
| 同じ世界を何度も並列に流す・途中の時点から分岐する | 動く |
| つまずきを拾い、何回中何回起きたかを出す | 動く。答えを伏せて仕込んだ 12 問で測ると、実走で起きた 11 件のうち 10 件を見つけた。見落としは残る |
| いつもの仕事の負担を見つける | **できない。** 拾うのは、その場でつまずいた出来事だけ。AI の社員は、書く手間や疲れを感じない。模擬の業務だけから、現場の課題を予想する使い方には向かない |
| 決まりの文書から、人が判断に迷う所を見つける（`worldsim doubts`） | 動く。見ていない 3 つの公的な決まりで、質問が実際に来た文を上に並べる力が 0.79（0.5 が偶然、1 が完璧）。社内の決まりではまだ測っていない |
| 職場の資料のフォルダーから、模擬の職場を作り、1 日動かして、つまずきを一覧にする（`worldsim intake`） | 動く（録音・古い形の Word と Excel（doc・xls）・PowerPoint はまだ読めず、次にすることを出す。Word に貼った画像の中の文字は読まない）。画面・電話・紙の受け渡しは動かせず、動かせない範囲として出す。**一覧に出るのは模擬の 1 日のつまずきと、資料に書いてある困りごとで、現場で本当に問題になっている物とは限らない。** 公開されている監査や振り返りの実例 3 つで 1 回測ると、後から指摘された問題 20 件のうち、上位 10 件に入った物は 0 件だった。別の実例 6 つで、AI に決まりの資料だけを渡した時と、実際に起きたことの記録も足した時を比べても、10 件のうちの当たりはClaude Sonnet で平均 1.3 件と 1.4 件、上位の Claude Opus で 1.8 件と 1.6 件で、ほとんど変わらなかった。今の職場の問題を言い当てる使い方には向かない |
| 変える前と後を比べる | 動く。4〜5 回ずつ流したとき、直した 9 件のうち 7 件で「直った」、悪くした 8 件のうち 6 件で「悪くなった」と出た。言い切れないときは、あと何回流せばよいかの目安を出す。悪くした 8 件のうち言い切れなかった 2 件は、目安の回数（3 回と 5 回ずつ）を流し足すと「悪くなった」と出た |
| 目的を果たしたかを、名前つきの目標ごとの割合で出す | 動く |
| 見つけた不具合を自動テストにする（直る前は失敗し、直ると成功する） | 動く。小さな Web アプリで確かめた |
| 開発する AI につまずきの包みを渡し、直して、直ったかを確かめる（`worldsim handoff`・`verify`） | 動く。小さな Web アプリで確かめた。実際に使われている Web アプリ 2 つでは、3 件の困りごとを直した後に流し直し、`compare` で「直った」と出た |
| 人どうしの行き違いや確認待ちを、つまずきとして数える | 画面の無い小さな職場では拾える（`npm run judge:dev`）。問題の無い職場でも指摘が出ることがある。本物のアプリを使う実走では確かめていない |
| 欠勤と復帰・依頼の集中・決まりの変更を途中で起こす | 動く（見本は [scenarios/busy_morning.yaml](scenarios/busy_morning.yaml)） |
| アプリの版の入れ替え・権限の変更を途中で起こす | 動く |
| 任意のアプリを載せる | Docker で動く Web アプリは、World の YAML だけで載る（[手順](docs/architecture.md#5-新しい-world-を足すとき)。見本は Redmine） |
| 別のアプリに組み込む | 動く（Docker もファイルも使わず、アプリの操作を人物の手にする。npm には未公開） |

## しくみ

「世界（World）」を立て、AI の人物（Actor）にシナリオどおり業務をさせて、起きたことを観測する。経費の見本はメモリ上で、Web アプリは Docker で動かす。中核（`src/core/`）は、特定のアプリ・実行環境・AI の提供元を知らない（[docs/architecture.md](docs/architecture.md) の「境目」）。

- 仕様: World（Infrastructure / Actors / Topology）+ Scenario（Events / 目標 / StopCondition）
- 操作: Run(World, Scenario) × N / Analyze(Run) / Compare(Run A, Run B)
- 見る: `npm run studio`（記録を Web の画面で読む・比べる・実行を始める。資料を入れて職場を作る）

くわしくは [docs/architecture.md](docs/architecture.md)、記録のファイルの形は [docs/artifact-schema.md](docs/artifact-schema.md)。

## 別のアプリに組み込む

このリポジトリで `npm pack` を実行し、別のプロジェクトから `npm install <生成された .tgz のパス>` で入れる。**npm にある同名のパッケージは別の製品**。JavaScript と TypeScript の両方で `import { simulate, compare } from "worldsim"` が使える。[組み込みの例と設定](docs/architecture.md#組み込みの口srcindexts)

## ライセンス

[Apache License 2.0](LICENSE)。著作権の表示は [NOTICE](NOTICE)。
