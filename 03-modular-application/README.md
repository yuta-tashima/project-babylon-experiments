# 03 — Modular application

This technical demo calculates one order with independently compiled WASI Preview 1 commands. An explicit manifest selects a subtotal module followed by up to three discount modules. The Node.js host runs each selected module in a fresh Wasmtime process and validates its reply before advancing the order.

| Run | Modules in order | Stage amounts in cents |
| --- | --- | --- |
| C baseline | C subtotal, C 10% discount | 3600 → **3240** |
| Rust replacement | Same C subtotal, Rust 20% discount | 3600 → **2880** |
| Additional C discount | Same subtotal and Rust discount, C flat discount | 3600 → 2880 → **2755** |

Each run uses quantity 3 and a unit price of 1200 cents. Percentage discounts round the deduction down to whole cents. The flat discount subtracts up to 125 cents, with a minimum result of zero. Replacing or adding a stage requires building only the new module and writing a new manifest. The host and all previously built modules retain their bytes.

## Requirements

Use Node.js 22 or later and trusted local copies of the WASI SDK, the Rust compiler with the `wasm32-wasip1` standard library, and Wasmtime with the options used in [order.mjs](order.mjs). The scripts use Node.js built-ins. The C build takes the absolute WASI SDK directory and selects its bundled `clang`, `wasm-ld`, and sysroot. The Rust build takes the absolute path to the installed `rustc` compiler binary inside its toolchain. Execution takes the absolute path to the Wasmtime executable. Inspection can run with Node.js alone.

## Build and reproduce

Run in PowerShell 7.4 or later from the public repository root. Substitute your installed toolchain locations and build from reviewed source. The example takes each pin directly from its locally built module before creating the corresponding manifest. For modules obtained elsewhere, get the expected pins through a trusted channel independent of the manifest.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$sdk = (Resolve-Path -LiteralPath '<WASI SDK installation directory>').Path
$rustc = (Resolve-Path -LiteralPath '<rustc compiler executable>').Path
$wasmtime = (Resolve-Path -LiteralPath '<Wasmtime executable>').Path
$src = '03-modular-application'
$work = Join-Path '.sandbox' ('modular-order-demo-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
$header = @('BABYLON-ORDER-MANIFEST 1', 'interface 1')

# C baseline
$subtotalWasm = Join-Path $work 'subtotal.wasm'
$tenWasm = Join-Path $work 'ten-percent.wasm'
node "$src/build.mjs" $sdk "$src/modules/subtotal.c" $subtotalWasm
node "$src/build.mjs" $sdk "$src/modules/ten-percent.c" $tenWasm
$subtotal = (Get-FileHash -Algorithm SHA256 -LiteralPath $subtotalWasm).Hash.ToLowerInvariant()
$ten = (Get-FileHash -Algorithm SHA256 -LiteralPath $tenWasm).Hash.ToLowerInvariant()
$base = Join-Path $work '01-baseline.manifest'
Set-Content -Encoding utf8 -LiteralPath $base -Value ($header + @("subtotal subtotal $subtotal", "discount ten-percent $ten"))
node "$src/order.mjs" inspect $base "subtotal=$subtotal" "ten-percent=$ten"
node "$src/order.mjs" run $wasmtime $base 3 1200 "subtotal=$subtotal" "ten-percent=$ten"

# Replace the 10% discount with a Rust 20% discount
$twentyWasm = Join-Path $work 'twenty-percent.wasm'
node "$src/build.mjs" $rustc "$src/modules/twenty-percent.rs" $twentyWasm
$twenty = (Get-FileHash -Algorithm SHA256 -LiteralPath $twentyWasm).Hash.ToLowerInvariant()
$replacement = Join-Path $work '02-replaced.manifest'
Set-Content -Encoding utf8 -LiteralPath $replacement -Value ($header + @("subtotal subtotal $subtotal", "discount twenty-percent $twenty"))
node "$src/order.mjs" run $wasmtime $replacement 3 1200 "subtotal=$subtotal" "twenty-percent=$twenty"

# Add a flat C discount after the Rust stage
$flatWasm = Join-Path $work 'flat-125.wasm'
node "$src/build.mjs" $sdk "$src/modules/flat-125.c" $flatWasm
$flat = (Get-FileHash -Algorithm SHA256 -LiteralPath $flatWasm).Hash.ToLowerInvariant()
$addition = Join-Path $work '03-added.manifest'
Set-Content -Encoding utf8 -LiteralPath $addition -Value ($header + @("subtotal subtotal $subtotal", "discount twenty-percent $twenty", "discount flat-125 $flat"))
node "$src/order.mjs" run $wasmtime $addition 3 1200 "subtotal=$subtotal" "twenty-percent=$twenty" "flat-125=$flat"
```

Each `run` prints a JSON object with `totalCents` and a `stages` array of `{id, cents}` objects. `inspect` prints the manifest and interface versions plus each stage's ID, role, verified SHA-256, and byte size. A failed build or order command exits 1 with a diagnostic and empty stdout. The build creates new output files exclusively. Use a fresh output filename to retry a build.

## Manifest and interface v1

A manifest is a UTF-8 text file of at most 1024 bytes with a final LF or CRLF. The first two lines are `BABYLON-ORDER-MANIFEST 1` and `interface 1`. Each following line gives a role, a unique ID, and a lowercase SHA-256 digest, separated by single spaces. The first stage is `subtotal`. Any remaining stages have role `discount`. An ID starts with a lowercase ASCII letter followed by up to 31 lowercase ASCII letters, digits, or hyphens. Each stage has a regular `<id>.wasm` file beside the manifest, up to 256 KiB.

The host requires a separate `id=sha256` argument for every stage. It checks every declaration and module against these pins, checks the core Wasm header, and runs the verified byte snapshots. The manifest controls stage selection and order. Pins verify module bytes by ID, so review the selected stages as well. `inspect` performs the same manifest, pin, size, and header checks without executing a guest. Full Wasm loading and validation happen in Wasmtime during `run`.

Each stage reads one ASCII request from stdin through EOF and writes exactly one ASCII reply. Messages use single spaces and a final LF. The baseline exchanges these messages.

| Direction | Subtotal stage | Discount stage |
| --- | --- | --- |
| Request | `BABYLON-ORDER 1 subtotal 3 1200` | `BABYLON-ORDER 1 discount 3600` |
| Reply | `BABYLON-ORDER 1 subtotal 3600` | `BABYLON-ORDER 1 discount 3240` |

Integers use unsigned decimal without leading zeroes except for `0`. Quantity is 1 to 1000. Unit price, subtotal, and intermediate results are 0 to 100,000,000 cents. The host checks that the subtotal equals quantity times unit price and that each discount result is at most its input. A pinned discount can implement any policy within those limits.

## Execution limits

- Each stage gets a bounded request, no directory preopens, and no inherited environment. The runner disables network inheritance, DNS lookup, TCP, UDP, HTTP, threads, guest stderr, and compilation caching.
- Each guest has 1,000,000 Wasm fuel, 1,048,576 host-call fuel, a 16 MiB linear-memory cap, one memory, one instance, one table of up to 10,000 elements, and a one-second Wasmtime execution timeout. The Node.js subprocess timeout is five seconds.
- Stdin and stdout use temporary regular files. The host accepts replies of at most 64 bytes and rejects larger replies before loading them. The runtime limits cover guest execution. Temporary output has no separate disk quota, and the native Wasmtime process has no separate memory quota.

## Run the public tests

```powershell
node 03-modular-application/test.mjs $sdk $rustc $wasmtime
if ($LASTEXITCODE -ne 0) { throw 'Experiment 03 tests failed' }
```

The suite builds fresh modules in an ignored `.sandbox/modular-order-test-*` directory. It verifies the three totals and compares SHA-256, file identity, and modification time for the host and previously built modules at each transition. It also checks explicit tool paths, exclusive output creation, inert inspection, pinning and tampering, malformed manifests and replies, numeric bounds, failure propagation, resource limits, and the absence of directory preopens and an inherited environment marker.

The walkthrough and public suite were verified on one Windows x64 PC with PowerShell 7.7.0, Node.js 24.19.0, WASI SDK 34, Rust 1.99.1, and Wasmtime 50.0.1. The suite passed 13 checks across 69 CLI invocations.
