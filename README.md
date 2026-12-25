# WorldSim

**どんなアプリや業務でも、AI の社員が働く職場で先に試し、現場の困りごとを見つけて、直して、良くなったかを確かめるまでを、人を集めずに回せる。**

*WorldSim puts LLM-driven coworkers in a simulated workplace and lets them do real work in your app, so you can find where people would get stuck, fix it, and check that it got better — before you ask real people to try it. Early stage; the documentation is in Japanese for now.*

> **開発の途中です。** 動く部分はありますが、見つけた課題を信じて判断に使える所までは来ていません。形や使い方は予告なく変わります。今できることと、まだのことは下の「今の状態」にあります。

## 核（VP）

機能を足す・削る・順番を決めるときは、下の目的のどれに効くかで決める。どれにも効かないものは作らない。

### 目的

1. **現場の課題を見つける** — アプリの使いにくさだけでなく、人どうしの行き違い、確認待ち、属人化、決まりを避けた自己流のやり方も見つける。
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
| AI は Claude の API を直接呼ぶ（鍵が無ければ `claude` コマンド）。1 回の実行の費用に上限を付ける | 動く（呼び出し 1 回は API の方が速い。API を使った実走の通しは、まだ確かめていない） |
| 同じ世界を何度も並列に流す・途中の時点から分岐する | 動く |
| つまずきを拾い、何回中何回起きたかを出す | 動くが、見落としがある |
| 変える前と後を比べる | 動くが、「直したら、直ったと出るか」は確かめていない |
| 目的を果たしたかを、名前つきの目標ごとの割合で出す | 動く |
| 人どうしの行き違いや確認待ちを、課題として数える | 分類はあるが、拾えるかは確かめていない |
| 欠勤と復帰・依頼の集中・決まりの変更を途中で起こす | 動く（見本は [scenarios/busy_morning.yaml](scenarios/busy_morning.yaml)） |
| アプリの入れ替え・権限の変更を途中で起こす | まだ |
| 任意のアプリを載せる | [Pleiad](https://github.com/OzEngineJP/pleiad) と、小さな Web アプリだけ |
| 別のアプリに組み込む | まだ（中核は Docker なしで動くが、組み込むための入口と見本が無い） |

## しくみ

「世界（World）」を立て、AI の人物（Actor）にシナリオどおり業務をさせて、起きたことを観測する。今の実行環境は Docker。中核（`src/core/`）は、特定のアプリ・実行環境・AI の提供元を知らない（[docs/architecture.md](docs/architecture.md) の「境目」）。

- 仕様: World（Infrastructure / Actors / Topology）+ Scenario（Events / 目標 / StopCondition）
- 操作: Run(World, Scenario) × N / Analyze(Run) / Compare(Run A, Run B)
- 見る: `worldsim studio`（記録を Web の画面で読む・比べる・実行を始める）

くわしくは [docs/architecture.md](docs/architecture.md)、記録のファイルの形は [docs/artifact-schema.md](docs/artifact-schema.md)。

## 動かす

要るもの: Docker（Compose v2）、Node.js 22.16 以降。AI を使うときは、Claude API の鍵（環境変数 `WORLDSIM_ANTHROPIC_API_KEY` か `ANTHROPIC_API_KEY`）か、[Claude Code](https://code.claude.com/docs) の `claude` コマンド。鍵があれば API を直接呼び、無ければ `claude` を使う（`--llm cli` で鍵があっても `claude` にする）。付属の世界は Pleiad を使うので、隣に置く（別の場所なら環境変数 `WORLDSIM_PLEIAD_REPO` で指す）。使う版は世界の `ref` でタグに固定してある。画面が開けないときは、人物を動かす前に止まる。

```bash
git clone https://github.com/OzEngineJP/pleiad.git
git clone https://github.com/tekalu1/worldsim.git
cd worldsim
npm install
npm test

# 台本どおりに端から端まで（AI を使わない。初回はイメージのビルドで時間がかかる）
npm run worldsim -- run --world worlds/pleiad_team.yaml --scenario scenarios/first_task.yaml --out runs/scripted --llm scripted

# 本物の AI で（鍵があれば Claude API、無ければ claude コマンド）
export WORLDSIM_ANTHROPIC_API_KEY=...
npm run worldsim -- run --world worlds/pleiad_team.yaml --scenario scenarios/first_task.yaml --out runs/first --model haiku --max-run-cost-usd 1

# 記録を画面で見る
npm run studio
```

AI を使う実行には、Claude の利用枠か費用がかかる（鍵があると API の料金がかかる）。1 試行の上限は `--max-llm-calls` と `--max-cost-usd`、1 回の実行（試行の合計と評価役）の上限は `--max-run-cost-usd` で決められる。

`runs/` には実行の記録が残る。その中の `checkpoints/` は世界の状態そのもの（対象アプリのトークンとメールの本文を含む）なので、共有しない。

## ライセンス

[Apache License 2.0](LICENSE)。著作権の表示は [NOTICE](NOTICE)。
