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
| AI は Claude の API を直接呼ぶ（鍵が無ければ `claude` コマンド）。1 回の実行の費用に上限を付ける | 動く（GitHub Actions で、API を使って 5 本同時に流して確かめた） |
| 同じ世界を何度も並列に流す・途中の時点から分岐する | 動く |
| つまずきを拾い、何回中何回起きたかを出す | 動くが、見落としがある |
| 変える前と後を比べる | 動くが、「直したら、直ったと出るか」は確かめていない |
| 目的を果たしたかを、名前つきの目標ごとの割合で出す | 動く |
| 見つけた不具合を自動テストにする（直る前は失敗し、直ると成功する） | 動く。小さな Web アプリで確かめた |
| 開発する AI に課題の包みを渡し、直して、直ったかを確かめる（`worldsim handoff`・`verify`） | 動く。小さな Web アプリで確かめた。操作がそこまで進まずに起きなかっただけでも「直った」と出ることがある |
| 人どうしの行き違いや確認待ちを、課題として数える | 画面の無い小さな職場では拾える（`npm run judge:dev`）。問題の無い職場でも指摘が出ることがある。本物のアプリを使う実走では確かめていない |
| 欠勤と復帰・依頼の集中・決まりの変更を途中で起こす | 動く（見本は [scenarios/busy_morning.yaml](scenarios/busy_morning.yaml)） |
| アプリの版の入れ替え・権限の変更を途中で起こす | 動く |
| 任意のアプリを載せる | Docker で動く Web アプリは、World の YAML だけで載る（[手順](docs/architecture.md#5-新しい-world-を足すとき)。見本は Redmine） |
| 別のアプリに組み込む | 動く（Docker もファイルも使わず、アプリの操作を人物の手にする。npm には未公開） |

## しくみ

「世界（World）」を立て、AI の人物（Actor）にシナリオどおり業務をさせて、起きたことを観測する。今の実行環境は Docker。中核（`src/core/`）は、特定のアプリ・実行環境・AI の提供元を知らない（[docs/architecture.md](docs/architecture.md) の「境目」）。

- 仕様: World（Infrastructure / Actors / Topology）+ Scenario（Events / 目標 / StopCondition）
- 操作: Run(World, Scenario) × N / Analyze(Run) / Compare(Run A, Run B)
- 見る: `worldsim studio`（記録を Web の画面で読む・比べる・実行を始める）

くわしくは [docs/architecture.md](docs/architecture.md)、記録のファイルの形は [docs/artifact-schema.md](docs/artifact-schema.md)。

## 別のアプリに組み込む

アプリの利用者が「この決まりに変えたらどうなるか」を試す機能を作れる。画面は通さず、アプリの操作を渡すと、AI の社員がそれを使って仕事をし、目標ごとの達した割合・困りごと・1 日の流れがオブジェクトで返る。Docker は要らない（Node.js 22.16 以降だけ）。

経費の申請と承認の決まりを比べる見本（[examples/expense](examples/expense)）は、次の手順で動く。AI の鍵が無ければ台本で流れだけを見る。

```bash
git clone https://github.com/tekalu1/worldsim.git
cd worldsim
npm install
npm run example     # 出た URL（http://127.0.0.1:3000）を開き、「この決まりに変えたらどうなるか」を押す
```

鍵を環境変数 `WORLDSIM_ANTHROPIC_API_KEY` に入れて起動すると、人物と評価役が本物の AI になる（費用がかかる。上限は決まり 1 つにつき $0.5。`MAX_COST_USD` で変える）。

いちばん小さい例:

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

進み具合（`onProgress`）・中止（`signal`）・費用と回数の上限（`limits`）・前後の比較（`compare`）・自分の AI の呼び方（`Model`）は [docs/architecture.md](docs/architecture.md) の「境目」にある。

## 動かす

要るもの: Docker（Compose v2）、Node.js 22.16 以降。AI を使うときは、Claude API の鍵（環境変数 `WORLDSIM_ANTHROPIC_API_KEY` か `ANTHROPIC_API_KEY`）か、[Claude Code](https://code.claude.com/docs) の `claude` コマンド。鍵があれば API を直接呼び、無ければ `claude` を使う（`--llm cli` で鍵があっても `claude` にする）。付属の世界の多くは Pleiad を使うので、隣に置く（別の場所なら環境変数 `WORLDSIM_PLEIAD_REPO` で指す。`worlds/redmine_office.yaml` は Pleiad が無くても動く）。使う版は世界の `ref` でタグに固定してある。画面が開けないときは、人物を動かす前に止まる。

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
