# Project BABYLON — Public Experiments

A research collection exploring practical uses of WebAssembly and WASI, building on [WASMUP](https://github.com/yuta-tashima/wasmup-experimental).

## 01 — Executable documents

A proof of concept: one JSON document carries its numeric inputs, a WebAssembly calculation module, and a SHA-256 digest. A reader explicitly executes the trusted module to reproduce the total.

- Sample input: 1200, 3500, 800 → 5500.
- Edit the inputs without recompiling the module.
- Move the document to another directory and reproduce the result.
- Reject changed module bytes and a mismatched trusted digest.

[Experiment 01: source and instructions](01-executable-document/README.md)

## 02 — Mobile AI agent

A JSON checkpoint carries a WASI module, task text, a knowledge note, and the agent's current stage. Two explicit steps classify and summarize the task. The second step can resume from a moved checkpoint in a fresh process with an independently pinned module.

The demo includes a deterministic mock and supports optional inference with models already installed in a local Ollama service.

[Experiment 02: source and instructions](02-mobile-ai-agent/README.md)

## 03 — Modular application

A versioned manifest selects separately compiled WASI Preview 1 modules for a small order calculation. With the same Node.js host and C subtotal module, the C baseline totals 3240 cents, a Rust discount replacement totals 2880 cents, and an added C flat discount totals 2755 cents.

The demo uses independently pinned modules and bounded Wasmtime execution. The reproduction instructions and verification cover one order pipeline on Windows x64.

[Experiment 03: source and instructions](03-modular-application/README.md)

## 04 — Verifiable computation

A JSON receipt carries a synthetic invoice, a WASI Preview 1 calculation, and a claimed result. Local replay with an independently pinned module reproduces a 5400-cent subtotal, a 2000-cent payment, and a 3400-cent balance. An optional independent input pin binds the replay to the expected invoice.

The demo covers reproducibility for this calculation. The receipt carries unsigned producer claims, and verification consists of running the module locally.

[Experiment 04: source and instructions](04-verifiable-computation/README.md)

## 05 — Self-modifying software

A pinned WASI lookup module measures its own work and proposes switching to a second pinned module. An explicit host command checks both guests against an independent lookup oracle before changing the active checkpoint. On nine queries, the switch reduces logical lookup probes from 476 to 48 with the same results. Fresh processes load the new selection, and explicit rollback restores the original module.

[Experiment 05: source and instructions](05-self-modifying-software/README.md)

## 06 — Distributed computing

Independent local processes run a pinned WASI aggregation over 4,096 synthetic records in four shards. A coordinator with two worker slots collects receipts out of dispatch order, retries one failed shard, and checks exact coverage and arithmetic with a BigInt oracle. Serial dispatch, concurrent dispatch, and offline receipt collection publish identical aggregate bytes.

[Experiment 06: source and instructions](06-distributed-computing/README.md)

## First-phase technical summary

Experiments 01–06 explore portable executable documents, resumable agent checkpoints, replaceable WASI modules, local computation replay, checked module selection and rollback, and local shard dispatch with offline receipt verification. The public repository contains the technical demonstrations. Product development is managed separately.

## 日本語

Project BABYLONは、WebAssembly/WASIを使った実用的なソフトウェアの可能性を探る研究開発計画です。実験01では、データと計算プログラムを一つのJSON文書に格納し、明示的な実行によって結果を再計算します。

実験02では、WASIモジュールと短いタスク、補足情報、処理状態をJSONに格納します。明示的な2回の実行でタスクを分類・要約し、分類後のJSONを別のディレクトリに移して処理を再開できます。

実験03では、注文計算を独立したWASIモジュールに分けます。ホストと小計モジュールを共通に使い、マニフェストで割引モジュールを差し替えたり追加したりします。

実験04では、サンプル請求書の入力、WASI計算モジュール、計算結果をJSONに格納します。独立に取得したモジュールのハッシュを指定してローカルで再実行し、結果を照合します。入力のハッシュも別途指定できます。

実験05では、WASI検索モジュールが探索回数を計測し、別のモジュールへの切り替えを提案します。明示的なコマンドで両方の結果を独立した参照実装と照合し、チェックポイントを更新します。9件の検索で結果は一致し、探索回数は476回から48回に減りました。新しいプロセスにも選択が引き継がれ、明示的なロールバックで元に戻せます。

実験06では、4,096件の合成データを4分割して、同じPC上の独立したワーカープロセスでWASI集計を実行します。2つの実行枠で完了順に結果を受け取り、失敗した1区画だけを再試行します。各区画の範囲と計算結果をBigIntで検証し、保存したレシートからオフラインでも同じ集計ファイルを生成できます。

これは技術実証であり、任意の文書を安全に実行できるという主張ではありません。公開実験と製品開発は別々に管理します。
