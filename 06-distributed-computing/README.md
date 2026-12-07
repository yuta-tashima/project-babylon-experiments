# 06 — Distributed computing

This technical demo distributes a synthetic integer aggregation to independent
worker processes on one PC. Each worker receives a portable task envelope
containing its shard and a C WASI Preview 1 module. The coordinator checks
every receipt against the expected task and an independent JavaScript BigInt
oracle. It publishes an aggregate only after it has verified exact shard
coverage. A fresh collector can verify relocated receipts offline.

## Requirements

Use Node.js 22 or later, a trusted local WASI SDK, and a trusted local Wasmtime
executable that supports the options in [runtime.mjs](runtime.mjs). The scripts
use Node.js built-ins. Following experiment 05, `build` takes the absolute SDK
directory and uses its bundled `clang`, `wasm-ld`, and sysroot. `run` and its
workers take the absolute Wasmtime executable path. On Windows, use absolute
paths with drive letters. `collect` uses Node.js and the reviewed local module
bytes to reconstruct the task identities. The workspace filesystem must
support hard links.

## Build, dispatch, and collect offline

Run in PowerShell 7.4 or later from the public repository root. Substitute your
installed tool locations. Take the module pin from your reviewed local build
or from a trusted source independent of the envelopes and receipts.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$sdk = (Resolve-Path -LiteralPath '<WASI SDK installation directory>').Path
$wasmtime = (Resolve-Path -LiteralPath '<Wasmtime executable>').Path
$cli = (Resolve-Path -LiteralPath '06-distributed-computing/distribute.mjs').Path
$sandbox = Join-Path (Split-Path -Parent $cli) '.sandbox'
if (!(Test-Path -LiteralPath $sandbox)) {
    New-Item -ItemType Directory -Path $sandbox | Out-Null
}
if ((Get-Item -Force -LiteralPath $sandbox).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'Use a non-linked experiment .sandbox directory'
}
$id = [guid]::NewGuid().ToString('N')
$build = Join-Path $sandbox "distributed-build-$id"
$serial = Join-Path $sandbox "distributed-serial-$id"
$demo = Join-Path $sandbox "distributed-demo-$id"
$offline = Join-Path $sandbox "distributed-collect-$id"
New-Item -ItemType Directory -Path $build, $serial, $demo, $offline | Out-Null

node $cli build $sdk $build
$pin = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $build 'aggregate.wasm')).Hash.ToLowerInvariant()
node $cli run $wasmtime $serial $build $pin 4096 4 1
node $cli run $wasmtime $demo $build $pin 4096 4 2 demo
Get-Content -LiteralPath (Join-Path $demo 'evidence.json')

Copy-Item -LiteralPath (Join-Path $demo 'receipts') -Destination $offline -Recurse
node $cli collect $offline $build $pin 4096 4
Get-FileHash -Algorithm SHA256 -LiteralPath @(
    (Join-Path $serial 'aggregate.json'),
    (Join-Path $demo 'aggregate.json'),
    (Join-Path $offline 'aggregate.json')
)
```

`run` accepts 0–4096 records, 1–16 shards, and 1–shard count worker slots. It
launches workers in batches of up to the slot count. Each attempt gets its own
process and directory. `demo` requires at least three shards and two slots.
It holds shard 00's receipt behind a local gate until shard 01's attempt
finishes and truncates shard 02's first task envelope. The worker rejects the
truncated envelope before launching Wasmtime. After the initial round, the
coordinator retries only failed or missing attempts once in fresh processes
and directories. It retains every receipt already accepted. An invalid receipt
from a successful attempt is a terminal rejection. `low-fuel` is a test
profile that gives the guest one unit of Wasm fuel.

`collect` reads only the copied receipts, the reviewed module from the build
directory, and the supplied pin and workload arguments. It reconstructs the
expected task identities and repeats the same checks with zero worker or
Wasmtime launches. Rejected commands exit 1 with a diagnostic on stderr and
empty stdout. A failed dispatch or collection leaves no new `aggregate.json`.

## Observed results

The default walkthrough aggregates **4,096 synthetic records** in **four
shards** of 1,024 records. The demo uses **two concurrent worker slots** and
**five attempts**, including one retry of shard 02. The coordinator collected
the receipts in order `01, 00, 03, 02`. The local trace shows that shard 00
started first and was still running when shard 01 exited. The controlled gate
accounts for part of shard 00's lifetime.

```json
{"count":4096,"sum":2045890202,"sumSquares":1363372001835272,"min":0,"max":1000000}
```

A one-shard run, the four-shard serial and concurrent runs, and the offline
collector produced byte-for-byte identical `aggregate.json` files. The two
four-shard runs also produced identical receipt bytes for each shard. The
aggregate is 349 bytes for the tested build, with SHA-256
`fe2aacd4f1b9b7d0d84d9e2176c7378039b8f61c58826b6d59b20dd528a51ab9`.
The aggregate includes the module digest, so its bytes depend on both the
dataset and the exact module build.

The concurrent run launched Wasmtime successfully four times and the
coordinator performed four oracle checks with zero verifier WASI runs. Each
verification pass still recomputes the sums, squares, and extrema across all
4,096 values. The verifier does one BigInt square per value and a linear
amount of arithmetic overall. Offline collection repeats that work.

## Workload and protocol v1

The ordered workload uses integers from 0 to 1,000,000. Record 0 is zero and
the last record is 1,000,000 when the workload has at least two records.
Interior record `i` is `((1664525 * i + 1013904223) mod 2^32) mod 1000001`.
For `n` records and `k` shards, shard `i` has ID `shard-NN` with zero-padded
decimal `NN` and covers `[floor(i*n/k), floor((i+1)*n/k))`. This gives
contiguous, disjoint ranges, including empty ranges. The coordinator binds
the ID, offset, and exact values to the expected job and merges verified
results in shard order.

The worker translates a verified task to binary stdin. The request is
ASCII `BDA1`, a 32-bit count, and that many 32-bit values, followed by EOF.
The guest checks the framing and bounds. Its 32-byte reply is ASCII `BDR1`,
a 32-bit count, 64-bit sum, 64-bit sum of squares, 32-bit minimum, and
32-bit maximum. Binary values are unsigned little-endian. The binary reply
uses zero extrema for empty input and JSON uses `null`. The largest possible
sum of squares, 4,096,000,000,000,000, fits in both `uint64_t` and JavaScript's
safe integer range.

JSON artifacts use compact UTF-8 without a BOM, the field order below, and one
final LF. Digests are lowercase SHA-256. `moduleSha256` hashes the raw core
WebAssembly bytes, which the task carries as standard padded base64.
`inputSha256` hashes the canonical input object and `taskSha256` hashes the
full canonical envelope. `receiptSha256` hashes the canonical receipt with
that digest field omitted. `datasetSha256` hashes the canonical values array.

| Artifact | Fields in order |
| --- | --- |
| Task | `kind`, `version`, `contract`, `input`, `inputSha256`, `module`, `moduleSha256` |
| Input | `shardId`, `offset`, `values` |
| Receipt | `kind`, `version`, `contract`, `shardId`, `inputSha256`, `taskSha256`, `moduleSha256`, `result`, `receiptSha256` |
| Result | `count`, `sum`, `sumSquares`, `min`, `max` |
| Aggregate | `kind`, `version`, `contract`, `datasetSha256`, `moduleSha256`, `result` |

The kinds are `babylon.shard-task`, `babylon.shard-receipt`, and
`babylon.numeric-aggregate`. Each uses version `1` and contract
`babylon.numeric-aggregate/v1`. The host supplies the module pin and expected
shard, input, and task identities separately to each worker. A self-consistent
edit with a recomputed embedded digest still has to match these expectations.
The coordinator rejects missing, duplicate, unexpected, malformed,
wrong-identity, and incorrect receipts.

## Bounds and scope

- Workspaces are existing, non-linked `distributed-*` directories directly
  under this experiment's `.sandbox`. A coordinator or build holds an
  exclusive workspace lock. Each attempt gets a fresh directory and guest
  scratch within it. Receipts and aggregates are flushed to staging files
  and published by exclusive hard link. Existing published files survive
  rejected writes. This assumes a trusted local workspace. A crash can
  leave scratch files or a stale lock.
- Modules are capped at 256 KiB, task envelopes at 384 KiB, receipts at
  1 KiB, and offline collection at 32 files. The guest request is at most
  16,392 bytes and the accepted reply is exactly 32 bytes. Stdin and stdout
  use regular scratch files, and the host checks the reply size before
  reading it. Scratch disk use and native process memory have no separate
  quotas.
- Wasmtime starts with a fixed `argv[0]`, an empty environment, and no
  directory preopens. The profile disables network inheritance, DNS lookup,
  TCP, UDP, HTTP, threads, guest stderr, and compilation caching. It permits
  one instance, one memory up to 16 MiB, and one table up to 10,000 elements.
  Normal execution has 1,000,000 units of Wasm fuel, 1,048,576 units of
  host-call fuel, and a one-second runtime timeout. The Wasmtime subprocess
  deadline is five seconds, the worker deadline is 16 seconds, and the SDK
  compiler deadline is 30 seconds.
- The trace records process lifetimes on one physical host. It contains no
  measurements of CPU overlap or performance. The hashes identify bytes
  and the receipts carry unsigned claims. Verification establishes arithmetic
  agreement with the trusted plan and oracle. The retry covers one controlled
  failure while the coordinator is running.

## Run the public tests

```powershell
node 06-distributed-computing/test.mjs $sdk $wasmtime
if ($LASTEXITCODE -ne 0) { throw 'Experiment 06 tests failed' }
```

Verified on Windows x64 with Node.js 24.19.0, WASI SDK 34 and Wasmtime 50.0.1.
The suite passed 13 checks across 46 top-level CLI invocations. It covers
repeat builds and WASI imports, boundary workloads, independent arithmetic
and exact coverage, process lifetimes and receipt order, the single retry,
receipt relocation, task and receipt rejection, explicit tool paths,
workspace locking, exclusive publication, and fuel exhaustion. The Wasmtime
and worker deadlines were configured and did not fire in this suite.
