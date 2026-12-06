# Project BABYLON — Public Experiments

A research collection exploring practical uses of WebAssembly and WASI, building on [WASMUP](https://github.com/yuta-tashima/wasmup-experimental).

## 01 — Executable documents

A proof of concept: one JSON document carries its numeric inputs, a WebAssembly calculation module, and a SHA-256 digest. A reader explicitly executes the trusted module to reproduce the total.

- Sample input: 1200, 3500, 800 → 5500.
- Edit the inputs without recompiling the module.
- Move the document to another directory and reproduce the result.
- Reject changed module bytes and a mismatched trusted digest.

[Experiment 01: source and instructions](01-executable-document/README.md)

## 日本語

Project BABYLONは、WebAssembly/WASIを使った実用的なソフトウェアの可能性を探る研究開発計画です。実験01では、データと計算プログラムを一つのJSON文書に格納し、明示的な実行によって結果を再計算します。

これは技術実証であり、任意の文書を安全に実行できるという主張ではありません。公開実験と製品開発は別々に管理します。