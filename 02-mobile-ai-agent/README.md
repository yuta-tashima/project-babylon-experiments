# 02 — Mobile AI agent

A JSON artifact carries a WASI command module, a short task, one knowledge note, and the current stage.
Each explicit `step` starts Wasmtime to plan the stage, calls the selected inference backend once, then starts Wasmtime again to apply the validated reply. The host checks the guest's request and state transition before writing a new artifact.

| Stage | Inference input | Next checkpoint |
| --- | --- | --- |
| `classify` | Task text | `summarize` with `schedule`, `supplies`, or `other` |
| `summarize` | Task text, saved label, and knowledge note | `done` with the same label and a summary |

`inspect` validates the artifact and prints its state without starting Wasmtime or calling inference. The deterministic mock uses English keywords for classification. Its summary combines the label, the first sentence (up to 220 UTF-8 bytes), and the knowledge note.

## Requirements and build

Use Node.js 22 or later, a trusted WASI SDK installation to build `agent.c` as a WASI Preview 1 command, and a trusted Wasmtime executable that accepts the flags in [wasi.mjs](wasi.mjs). The demo uses only Node.js built-ins. The public workflow was verified on Windows x64 with Node.js 24.19.0, WASI SDK 34, and Wasmtime 50.0.1.

Run in PowerShell 7 from the public repository root. Substitute the paths to your installed SDK and Wasmtime.

```powershell
$sdk = (Resolve-Path -LiteralPath '<WASI SDK installation directory>').Path
$wasmtime = (Resolve-Path -LiteralPath '<Wasmtime executable path>').Path
$clang = Join-Path $sdk 'bin/clang.exe'
$linker = Join-Path $sdk 'bin/wasm-ld.exe'
$sysroot = Join-Path $sdk 'share/wasi-sysroot'
$runner = (Resolve-Path '02-mobile-ai-agent/agent.mjs').Path
$task = (Resolve-Path '02-mobile-ai-agent/sample.json').Path

$work = Join-Path (Get-Location).Path ('.sandbox/mobile-agent-' + [guid]::NewGuid().ToString('N'))
$source = Join-Path $work 'source'
$destination = Join-Path $work 'destination'
New-Item -ItemType Directory -Path $work, $source, $destination | Out-Null
$module = Join-Path $work 'agent.wasm'
& $clang --no-default-config --target=wasm32-wasip1 "--sysroot=$sysroot" "-fuse-ld=$linker" `
    -std=c17 -Os -Wall -Wextra -Werror '-Wl,--strip-all' '02-mobile-ai-agent/agent.c' -o $module
if ($LASTEXITCODE -ne 0) { throw 'WASI SDK build failed' }

$pin = (Get-FileHash -LiteralPath $module -Algorithm SHA256).Hash.ToLowerInvariant()
```

If you already have an independently trusted prebuilt `agent.wasm`, set `$module` to its path and use the SHA-256 established for that module. Record or obtain the expected digest through a trusted channel independently of the artifact. The receiver needs the public runner, Wasmtime, and that digest. The JSON already carries the module bytes.

## Reproduce the mock handoff

```powershell
Push-Location $source
try {
    node $runner pack $module $task start.json
    if ($LASTEXITCODE -ne 0) { throw 'Pack failed' }
    node $runner step $wasmtime $pin start.json checkpoint.json --backend mock
    if ($LASTEXITCODE -ne 0) { throw 'Classification failed' }
    Move-Item -LiteralPath checkpoint.json -Destination $destination
} finally { Pop-Location }

Push-Location $destination
try {
    node $runner inspect $pin checkpoint.json
    if ($LASTEXITCODE -ne 0) { throw 'Inspect failed' }
    node $runner step $wasmtime $pin checkpoint.json done.json --backend mock
    if ($LASTEXITCODE -ne 0) { throw 'Resume failed' }
} finally { Pop-Location }
```

The first step and inspection print `{"stage":"summarize","label":"schedule","summary":null}`. The second step writes `done.json` and prints the final state with this summary.

```text
[schedule] Move the workshop to Friday. Context: Workshop coordinators approve timetable changes.
```

The mock is also the default when `--backend` is omitted.

## Optional local Ollama handoff

Use a trusted Ollama service at `127.0.0.1:11434` with structured chat and support for the `:local` model source. Select an already installed model with an explicit `name:tag` on each step. The host appends `:local` and sends one direct request to `/api/chat`. A missing model fails the step. There are no fetches of model weights, auto pulls, cloud fallbacks, or redirects in the runner.

Create fresh source and destination directories, reuse the trusted module and pin, and pack a UTF-8 JSON task as above. To reproduce the prior model selections, use the following task and commands if both tags are already installed. You can also use other installed models.

```json
{
  "text": "金曜日の研修を月曜日の午後2時に変更してください。",
  "knowledge": "研修の日程変更には担当者の承認が必要です。"
}
```

```powershell
Push-Location $source
try {
    node $runner step $wasmtime $pin start.json checkpoint.json --backend ollama --model lfm3:1.7b-q4_K_M
    if ($LASTEXITCODE -ne 0) { throw 'Classification failed' }
    Move-Item -LiteralPath checkpoint.json -Destination $destination
} finally { Pop-Location }

Push-Location $destination
try {
    node $runner step $wasmtime $pin checkpoint.json done.json --backend ollama --model qwen3.5:2b
    if ($LASTEXITCODE -ne 0) { throw 'Resume failed' }
} finally { Pop-Location }
```

### Prior live run

On December 6, 2026, a live run with Ollama 0.40.21 used two already installed models on the same Windows x64 PC. In the first Node process, `lfm3:1.7b-q4_K_M` classified the Japanese task as `schedule`. After the checkpoint was moved to a different working directory, a fresh Node process resumed it with `qwen3.5:2b`, which returned this summary.

> Please change the training schedule to 2 PM on Monday as it requires the supervisor's approval for scheduling changes.

The summary was in English despite the instruction to use the task language. It rendered `担当者` (“person in charge”) as “supervisor.” The run demonstrated one task and one model order on one PC. Cross-machine and cross-OS handoff remain unverified. The host validates the reply format and size. Language and accuracy depend on the model.

## Trust and execution limits

- Run only modules you built or otherwise independently trust, using a trusted host runner and Wasmtime executable. The host checks the declared digest and the independent pin against the decoded module before execution. The pin covers the module only. A schema-valid edit to the task, knowledge, or saved state can pass validation. Treat the pin as a byte check, and obtain provenance for the artifact separately.
- The versioned JSON schema validates fields and state, canonical base64, and UTF-8. Artifacts are capped at 384 KiB and modules at 256 KiB. Task text, knowledge, and summary are single lines capped at 1,024, 256, and 512 UTF-8 bytes respectively.
- Each guest invocation runs with 1,000,000 fuel units, a 16 MiB linear-memory cap, one memory and one instance, a one-second runtime execution timeout, and a five-second host subprocess timeout. The guest receives no directory preopens, inherited environment, or network permissions. The trusted guest writes a bounded response and the host accepts at most 2 KiB. These are execution limits for the trusted demo.
- The Ollama request is non-streaming, omits tools, and sets `think: false` and `keep_alive: 0` to request unload after inference. The context is 2,048 tokens and generation is capped at 24 tokens for classification and 128 for summarization. The HTTP exchange has a 60-second deadline and 8 KiB request and 16 KiB response body caps. The host rejects remote or incomplete replies, tool calls, and values outside the expected label or summary format.
- Steps create new files exclusively and reject completed tasks. If a write is interrupted, resume from the last valid artifact with a fresh output filename.

## Run the public tests

From the repository root, use the module and Wasmtime paths from the build section.

```powershell
node 02-mobile-ai-agent/test.mjs $module $wasmtime
if ($LASTEXITCODE -ne 0) { throw 'Workflow tests failed' }
node 02-mobile-ai-agent/ollama.test.mjs
if ($LASTEXITCODE -ne 0) { throw 'Ollama adapter tests failed' }
```

The workflow suite verifies fresh-process resume, independent pinning, validation and bounds, inspection, guest protocol rejection, explicit backend selection, and file handling on retry or failure. The adapter suite uses simulated HTTP responses and requires no Ollama server or model.
