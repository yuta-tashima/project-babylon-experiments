# 04 — Verifiable computation

This technical demo packages a synthetic invoice, the WASI Preview 1 command
that reconciles it, and the claimed result into a portable JSON receipt. A
verifier supplies its own module SHA-256 pin and explicitly replays the command
in a fresh local Wasmtime process. For the sample invoice, replay calculates a
subtotal of **5400 cents**, a payment of **2000 cents**, and an outstanding
balance of **3400 cents**.

## Requirements

Use Node.js 22 or later, a trusted local WASI SDK installation, and a trusted
local Wasmtime executable that supports the options in [runtime.mjs](runtime.mjs).
The scripts use Node.js built-ins. `build` takes the absolute SDK directory and
uses its bundled `clang`, `wasm-ld`, and sysroot. `produce` and `verify` take the
absolute path to the Wasmtime executable. `inspect` needs only Node.js.

## Build and replay

Run in PowerShell 7.4 or later from the public repository root. Substitute your
installed tool locations. In this walkthrough the reviewed local build supplies
the module pin and the original fixture supplies the input pin. A verifier
receiving a receipt from elsewhere must obtain the expected module pin and, if
binding a particular invoice, the expected input pin from trusted sources
independent of the receipt.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$sdk = (Resolve-Path -LiteralPath '<WASI SDK installation directory>').Path
$wasmtime = (Resolve-Path -LiteralPath '<Wasmtime executable>').Path
$cli = (Resolve-Path -LiteralPath '04-verifiable-computation/compute.mjs').Path
$sample = (Resolve-Path -LiteralPath '04-verifiable-computation/sample.json').Path
$inputPin = (Get-FileHash -Algorithm SHA256 -LiteralPath $sample).Hash.ToLowerInvariant()
$work = Join-Path (Get-Location).Path ('04-verifiable-computation/.sandbox/demo-' + [guid]::NewGuid().ToString('N'))
$producer = Join-Path $work 'producer'
$verifier = Join-Path $work 'verifier'
New-Item -ItemType Directory -Path $producer, $verifier -Force | Out-Null

Push-Location -LiteralPath $producer
try {
    node $cli build $sdk reconcile.wasm
    $modulePin = (Get-FileHash -Algorithm SHA256 -LiteralPath 'reconcile.wasm').Hash.ToLowerInvariant()
    node $cli produce $wasmtime reconcile.wasm $modulePin $sample receipt.json
    Move-Item -LiteralPath 'receipt.json' -Destination (Join-Path $verifier 'invoice.json')
} finally {
    Pop-Location
}

Push-Location -LiteralPath $verifier
try {
    node $cli inspect invoice.json $modulePin $inputPin
    node $cli verify $wasmtime invoice.json $modulePin $inputPin
} finally {
    Pop-Location
}
```

The receipt is the only artifact transferred from the producer. `inspect`
checks the schema, encodings, sizes, core WebAssembly header, digests, and pins
without loading the WASI tooling or executing the guest. It reports the
claimed result and producer-reported metadata. `verify` repeats those checks,
runs the checked module byte snapshot, and compares the typed results. The
sample verification reports `status` as `match`, `inputPinChecked` as `true`,
and the following `result`.

```json
{"subtotalCents":5400,"paidCents":2000,"outstandingCents":3400}
```

Omit the final input pin to replay the receipt's own input without binding it to
an independently expected invoice. `build` and `produce` create new output
files exclusively. Failures leave stdout empty and write a diagnostic to stderr.

| Exit | Diagnostic or outcome |
| ---: | --- |
| 0 | Success. For `verify`, the replay matched. |
| 1 | Usage, format, size, or execution failure. `INPUT_INTEGRITY` and `MODULE_INTEGRITY` identify a disagreement with an embedded digest. |
| 2 | `RESULT_MISMATCH`. The claimed and replayed results appear in the diagnostic. |
| 3 | `MODULE_PIN` or `INPUT_PIN`. The bytes disagree with the corresponding independent pin. This check precedes guest execution. |

## What a match establishes

A match records that this local verifier replayed the pinned module on the
receipt input under the configured Wasmtime profile and reproduced all three
amounts. The optional input pin binds the replay to the expected input bytes.
Correctness depends on the guest and its specification. The tests check several
cases against a separate BigInt calculation.

An editor can change `paidCents` from 2000 to 2100, replace `inputSha256` with the
digest of the changed canonical input, and claim the corresponding 3300-cent
outstanding balance. The same pinned module will reproduce that changed result.
The tests exercise these receipts.

| Receipt edit | Verification with module pin only | Verification with both original pins |
| --- | --- | --- |
| Change only the claimed result | `RESULT_MISMATCH`, exit 2 | `RESULT_MISMATCH`, exit 2 |
| Change payment and keep the old input digest | `INPUT_INTEGRITY`, exit 1 | `INPUT_INTEGRITY`, exit 1 |
| Change payment and rewrite the input digest, keeping the old result | `RESULT_MISMATCH`, exit 2 | `INPUT_PIN`, exit 3 |
| Change payment, rewrite its digest, and update both result amounts that depend on payment | `match`, exit 0, 3300 cents outstanding | `INPUT_PIN`, exit 3 |
| Change module bytes and rewrite the module digest | `MODULE_PIN`, exit 3 | `MODULE_PIN`, exit 3 |

Embedded digests are consistency checks that anyone editing the receipt can
recompute. The receipt carries unsigned producer claims, including its execution
metadata. Local replay has no mechanism to establish authorship, invoice
authenticity, or that the producer executed the guest. This demo uses neither
cryptographic proof of execution nor remote attestation. The result applies to
the local replay of this integer guest. Cross-machine validation is outside the
demo's scope.

## Contract and canonical encoding

The `babylon.invoice-reconciliation/v1` contract accepts `lines` followed by
`paidCents`. Each of the 1–8 ordered lines has a `quantity` from 1 to 1000 and
`unitCents` from 0 to 100,000, in that field order. The payment is an integer
from 0 to 800,000,000 cents. The guest validates the request and uses 64-bit
integer arithmetic to sum quantity times unit price. The reply contains
`subtotalCents`, `paidCents`, and `outstandingCents` in that order. The balance is
subtotal minus payment, so a negative balance represents overpayment.

The guest reads `BRC1` followed by the line count, the payment, and each
quantity and unit price pair in input order. The numeric fields are unsigned
32-bit little-endian integers. The request is 20–76 bytes and ends at EOF. The
guest writes one canonical JSON object to stdout. The test checks that the
compiled guest imports only the WASI functions `fd_read`, `fd_write`, and
`proc_exit`.

The fixture, receipt, and reply use UTF-8 without a BOM, compact JSON in the
specified field order, and one final LF. Integers use plain decimal. The host
rejects duplicate, missing, unknown, and reordered fields, alternate encodings
of the same value, and extra whitespace. The SHA-256 input digest covers the
canonical input object including its final LF. The module digest covers raw
WebAssembly bytes.

The receipt fields appear in this order.

| Field | Value |
| --- | --- |
| `kind` | `babylon.computation-receipt` |
| `version` | Integer `1` |
| `contract` | `babylon.invoice-reconciliation/v1` |
| `input` | Canonical invoice object |
| `inputSha256` | Lowercase SHA-256 of the canonical input |
| `module` | Core WebAssembly bytes in standard padded base64 |
| `moduleSha256` | Lowercase SHA-256 of the module bytes |
| `result` | Claimed typed result |
| `producerReportedExecution` | `runner`, `profile`, `platform`, `arch` in that order. The runner is `wasmtime-cli`. The profile is `babylon.wasi-preview1-bounded/v1`. The platform is `win32`, `linux`, or `darwin`, and the architecture is `x64` or `arm64`. |

## Execution limits

- The input file cap is 1 KiB, the module cap is 256 KiB, the receipt cap is
  384 KiB, and the accepted reply cap is 128 bytes.
- Each replay starts Wasmtime in a fresh scratch directory with fixed `argv[0]`,
  an empty environment, and no directory preopens. The runner disables network
  inheritance, DNS lookup, TCP, UDP, HTTP, threads, guest stderr, and compilation
  caching.
- The runtime allows one instance, one memory with up to 16 MiB of linear
  memory, and one table with up to 10,000 elements. It sets 1,000,000 Wasm fuel,
  1,048,576 host-call fuel, a one-second Wasmtime timeout, and a five-second
  subprocess timeout. The build has a 30-second compiler deadline.
- Stdin and stdout use temporary regular files. The host checks the reply size
  before reading it. Scratch disk use and native Wasmtime memory have no
  separate quotas. The Node.js runtime and tool binaries are trusted dependencies.

## Run the public tests

```powershell
node 04-verifiable-computation/test.mjs $sdk $wasmtime
if ($LASTEXITCODE -ne 0) { throw 'Experiment 04 tests failed' }
```

The suite compiles fresh modules in the experiment's ignored `.sandbox`
directory. It checks replay after relocation, repeat builds, integer boundaries,
pin and mismatch diagnostics, canonical encoding, exclusive writes, and inert
inspection of a module that traps on execution. It also checks traps, nonzero
guest exits, resource limits, invalid replies, fixed guest arguments, and the
absence of directory preopens and the host environment marker.

Verified on Windows x64 with Node.js 24.19.0, WASI SDK 34, and Wasmtime
50.0.1: 14 checks passed across 64 CLI invocations. Cross-machine and
cross-OS replay remain untested.
