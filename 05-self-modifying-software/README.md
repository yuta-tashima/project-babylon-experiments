# 05 — Self-modifying software

This technical demo adapts a lookup program by selecting between two reviewed,
independently pinned WASI Preview 1 modules. The active linear-search guest
counts its own lookup probes and emits a proposal to use the binary-search
module. An explicit `adapt` command evaluates that proposal against an
independent lookup oracle and publishes a new checkpoint if it passes. A fresh
process reads the checkpoint and runs the selected module. The explicit
`rollback` command restores the original selection.

On the fixed nine-query workload, the binary guest used **48 logical probes**
compared with **476** for the linear guest. Both returned
`[63,62,61,60,-1,-1,32,0,-1]`. The host and both compiled modules kept the same
bytes across adaptation and rollback. The measurement counts elements examined
during lookup, excluding validation, startup, and I/O.

## Requirements

Use Node.js 22 or later, a trusted local WASI SDK, and a trusted local Wasmtime
executable that supports the options in [runtime.mjs](runtime.mjs). The scripts
use Node.js built-ins. `build` takes the absolute SDK directory and uses its
bundled `clang`, `wasm-ld`, and sysroot. `run` and `adapt` take the absolute
Wasmtime executable path. `init`, `inspect`, and `rollback` need only Node.js.

## Build, adapt, and roll back

Run in PowerShell 7.4 or later from the public repository root. Substitute your
installed tool locations. Take the two pins from your reviewed local builds
or from a trusted source independent of the checkpoint.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$sdk = (Resolve-Path -LiteralPath '<WASI SDK installation directory>').Path
$wasmtime = (Resolve-Path -LiteralPath '<Wasmtime executable>').Path
$cli = (Resolve-Path -LiteralPath '05-self-modifying-software/lookup.mjs').Path
$sandbox = Join-Path (Split-Path -Parent $cli) '.sandbox'
if (!(Test-Path -LiteralPath $sandbox)) {
    New-Item -ItemType Directory -Path $sandbox | Out-Null
}
if ((Get-Item -Force -LiteralPath $sandbox).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'Use a non-linked experiment .sandbox directory'
}
$work = Join-Path $sandbox ('self-modifying-demo-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null

node $cli build $sdk $work linear-v1
node $cli build $sdk $work binary-v1
$linear = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $work 'linear-v1.wasm')).Hash.ToLowerInvariant()
$binary = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $work 'binary-v1.wasm')).Hash.ToLowerInvariant()

node $cli init $work $linear $binary
node $cli inspect $work $linear $binary
node $cli run $wasmtime $work $linear $binary
node $cli adapt $wasmtime $work $linear $binary
node $cli run $wasmtime $work $linear $binary
node $cli rollback $work $linear $binary
node $cli run $wasmtime $work $linear $binary
```

The linear guest emits these lines directly on stdout when asked to observe
the fixed workload.

```text
BABYLON-LOOKUP 1 476 63 62 61 60 -1 -1 32 0 -1
BABYLON-CHANGE 1 linear-v1 binary-v1 late-lookups-v1 fewer-comparisons 476
```

The CLI reports the following outcomes as JSON. The binary guest reports the
same indices with a count of 48 and the CLI reports a null proposal.

| Command | Status | Revision | Active module | Logical probes |
| --- | --- | ---: | --- | ---: |
| `init` | `initialized` | 0 | `linear-v1` | |
| `inspect` | `inspected` | 0 | `linear-v1` | |
| `run` | `ran` | 0 | `linear-v1` | 476 |
| `adapt` | `applied` | 1 | `binary-v1` | 476 → 48 |
| Fresh `run` | `ran` | 1 | `binary-v1` | 48 |
| `rollback` | `rolled-back` | 2 | `linear-v1` | |
| Fresh `run` | `ran` | 2 | `linear-v1` | 476 |

## Proposal and evaluation

The guest request starts with ASCII `BLK1`, followed by three unsigned
32-bit little-endian fields for mode, value count, and target count. The
remaining fields are signed 32-bit little-endian integers, with values first
and then targets. There are 0–64 strictly increasing values and 1–16 targets.
The request is exactly 20–336 bytes and ends at EOF. The guest validates these
constraints before searching.

Mode `0` requests evaluation. Mode `1` permits the linear guest to propose a
change once it measures at least 128 probes. The host uses mode `1` only for
`late-lookups-v1`, which contains the 64 even integers from −64 through 62 and
targets `[62,60,58,56,64,61,0,-64,-65]`. The reply uses canonical ASCII with
single spaces and one LF per line. Each index is zero-based, and `-1` denotes a
miss. The optional change line names the origin, replacement ID, workload,
objective, and observed probe count. The only accepted replacement ID is
`binary-v1`. The host constructs its file path from the workspace and the
known module ID, and runs a snapshot of the bytes after checking their pin.

`run` reports the proposal without making a change. `adapt` obtains a fresh
proposal from the active guest while holding the change lock. It tests both
guests in evaluation mode against JavaScript's `indexOf` on five fixtures and
the fixed workload. Fixtures cover empty and singleton arrays, signed
extremes, repeated targets, hits and gaps, odd and even array lengths, and
16 targets. The host derives each expected linear count independently from
the oracle indices and checks the proposal count against a separate workload
replay. It checks the reviewed binary guest's measured count against the
request bounds. Both guests must match the oracle on all six cases, and the
binary guest must use strictly fewer probes on the fixed workload.

## Checkpoint and execution limits

- Workspaces are existing, non-linked directories named `self-modifying-*`
  directly under this experiment's `.sandbox`. The two builds create their
  module files exclusively. Build and guest scratch stay in the workspace.
- `active.json` uses compact UTF-8 JSON with one final LF. The fields are
  `kind`, `version`, `revision`, `active`, and `previous`, in that order.
  Module identities contain `id` and `sha256`. The host accepts only the three
  checkpoint states shown above with the supplied pins. The previous module is
  null at revision 0 and is the prior active module at revisions 1 and 2.
- `inspect` reads one checkpoint snapshot and checks the active file's
  header and digest without starting Wasmtime. `init` checks both modules.
  `rollback` checks the prior module before restoring it. The CLI exits 1
  with a diagnostic on stderr and empty stdout on rejection.
- Cooperating writers acquire an exclusive `.change-lock`. Initialization
  publishes a flushed staging file with an exclusive hard link. Adaptation
  and rollback flush a same-directory staging file and atomically rename it
  over the checkpoint. Rejections before publication preserve the checkpoint.
  This assumes a trusted local workspace and a filesystem that supports hard
  links and atomic replacement. A crash can leave a stale lock or scratch
  file, or occur after publication before success is reported. The directory
  entry itself is outside the file flush.
- Every guest invocation starts a fresh Wasmtime process with file-backed
  standard I/O, fixed `argv[0]`, an empty environment, and no directory
  preopens. The runner disables network inheritance, DNS, TCP, UDP, HTTP,
  threads, guest stderr, and compilation caching.
- Wasmtime gets 1,000,000 Wasm fuel, 1,048,576 host-call fuel, and one second
  to execute. The runner allows one instance, one memory of up to 16 MiB,
  and one table of up to 10,000 elements. The subprocess deadline is five
  seconds. Modules are capped at 256 KiB and accepted replies at 256 bytes.
  Scratch disk use and native Wasmtime memory have no separate quotas. The
  compiler deadline is 30 seconds. The Node.js runtime, compiler, and
  Wasmtime executable are trusted dependencies.

## Run the public tests

```powershell
node 05-self-modifying-software/test.mjs $sdk $wasmtime
if ($LASTEXITCODE -ne 0) { throw 'Experiment 05 tests failed' }
```

The suite compiles both guests twice and checks their WASI imports, raw replies,
and proposal threshold. It exercises fresh-process persistence, exclusive
writes, inert inspection, explicit tool paths, the change lock, and rollback.
It also checks that pin mismatches, invalid checkpoints, rejected proposals,
wrong results, equal probe counts, and runaway execution preserve checkpoint
bytes, file identity, modification time, and workspace entries.

Verified on Windows x64 with Node.js 24.19.0, WASI SDK 34, and Wasmtime
50.0.1. The public suite passed 14 checks across 57 CLI processes.
