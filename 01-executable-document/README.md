# Executable document / 実行可能文書

Requirements: Node.js 24 (tested), a WASI Preview 1 C compiler (such as WASI SDK 34 through WASMUP), and Wasmtime 50.0.1 (tested). Build total.c as a WASI command module. For example, in an already configured WASMUP checkout, use its documented build command:

    node cli.mjs --toolchain-root <PASS-receipt-directory> build <absolute-path-to-total.c>

Use the emitted Built path as the module path below. Alternatively use a configured WASI SDK clang to compile total.c to a WASI command. No dependencies to install for this reader itself.

From the public repository root (replace placeholders with actual paths; create a fresh output directory):

    node 01-executable-document/probe.mjs pack <module.wasm> 01-executable-document/data.json <new-document.json>
    node 01-executable-document/probe.mjs open-trusted <wasmtime-executable> <document.json> <trusted-sha256>

Record the SHA-256 of the module you built and independently trust before exchanging documents. The pack command also prints this digest. Never accept a trusted hash supplied only by an untrusted document. Expected result: {"count":3,"total":5500}. Change the final data value to 1800 in a copy and repeat: total 6500. Changing the module digest must fail.

The format is version 1, kind babylon.amount-total, data (1–1000 integers, 0–1000000), module (canonical base64 WASI command), and sha256 (hex). The module travels inside the JSON. A compatible host runtime and independently trusted module digest are still required. There is no automatic execution when viewing the JSON.

The reader checks bounds, module encoding, digest, allowed imports and the WASI entry point. Wasmtime is invoked with network disabled, no directory preopens, fuel, linear memory and time limits. Use only locally built or otherwise independently trusted modules; the digest is not a signature, and limits are not a proof of isolation. WASI libc can import clock_time_get. General determinism and cross-platform compatibility have not been established.

実験はWindows x64で検証。任意の不明なWASMを実行するためのビューアーではありません。ハッシュは署名ではなく、実行するモジュールの信頼性は別途確認してください。

## Verification
Windows x64: fresh WASMUP build, original total 5500, moved document total 5500, edited inputs total 6500, wrong trusted digest and tampered digest rejected. No other OS verified.
