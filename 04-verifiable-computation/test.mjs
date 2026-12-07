import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, renameSync, writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWasi } from './build.mjs';
import { absoluteToolPath, executablePath } from './files.mjs';

assert.equal(process.argv.length, 4, 'Usage: test.mjs <absolute-wasi-sdk-dir> <absolute-wasmtime-executable>');
const sdk = absoluteToolPath(process.argv[2], 'WASI SDK directory');
const wasmtime = executablePath(process.argv[3], 'Wasmtime executable');
const here = fileURLToPath(new URL('.', import.meta.url));
const cli = join(here, 'compute.mjs');
const sandbox = resolve(here, '.sandbox');
mkdirSync(sandbox, { recursive: true });
const work = mkdtempSync(join(sandbox, 'reconciliation-test-'));
const producer = join(work, 'producer');
const verifier = join(work, 'verifier');
mkdirSync(producer);
mkdirSync(verifier);

let commands = 0;
let passes = 0;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => JSON.stringify(value) + '\n';

function call(cwd, args) {
  const output = join(work, String(++commands).padStart(2, '0'));
  const stdoutPath = output + '.stdout';
  const stderrPath = output + '.stderr';
  const stdout = openSync(stdoutPath, 'wx');
  const stderr = openSync(stderrPath, 'wx');
  let run;
  try {
    run = spawnSync(process.execPath, [cli, ...args], {
      cwd, shell: false, windowsHide: true, timeout: 45_000, stdio: ['ignore', stdout, stderr],
      env: { ...process.env, BABYLON_RECONCILIATION_TEST_MARKER: 'host-only' },
    });
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
  if (run.error) throw run.error;
  return { status: run.status, stdout: readFileSync(stdoutPath, 'utf8'), stderr: readFileSync(stderrPath, 'utf8') };
}

function ok(run) {
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  return JSON.parse(run.stdout);
}

function fails(run, status, diagnostic) {
  assert.equal(run.status, status, JSON.stringify(run));
  assert.equal(run.stdout, '');
  assert.match(run.stderr, diagnostic);
}

function test(name, action) {
  action();
  ++passes;
  console.log(`PASS ${name}`);
}

function write(directory, filename, content) {
  const path = join(directory, filename);
  writeFileSync(path, content, { flag: 'wx' });
  return path;
}

// Independent test oracle. The producer and verifier both obtain their results from WASI.
function reference({ lines, paidCents }) {
  const total = lines.reduce((sum, line) => sum + BigInt(line.quantity) * BigInt(line.unitCents), 0n);
  return { subtotalCents: Number(total), paidCents, outstandingCents: Number(total - BigInt(paidCents)) };
}

const inputPath = join(producer, 'input.json');
copyFileSync(join(here, 'sample.json'), inputPath);
const inputBytes = readFileSync(inputPath);
const sample = JSON.parse(inputBytes);
const inputPin = digest(inputBytes);
const modulePath = join(producer, 'reconcile.wasm');
const archivedModule = join(work, 'original-module.wasm');
const receiptPath = join(verifier, 'relocated.json');
const missingRuntime = join(work, 'missing-wasmtime');
let modulePin;
let moduleBytes;
let original;
let firstReplay;

function produce(out, { module = 'reconcile.wasm', pin = modulePin, input = 'input.json', runtime = wasmtime } = {}) {
  return call(producer, ['produce', runtime, module, pin, input, out]);
}

function verify(path, expectedInput, { pin = modulePin, runtime = wasmtime } = {}) {
  const args = ['verify', runtime, basename(path), pin];
  if (expectedInput !== undefined) args.push(expectedInput);
  return call(verifier, args);
}

function variant(name, changes) {
  return write(verifier, name + '.json', encode({ ...original, ...changes }));
}

test('fresh compile, production and relocated replay with both independent pins', () => {
  assert.equal(existsSync(modulePath), false);
  const build = ok(call(producer, ['build', sdk, 'reconcile.wasm']));
  moduleBytes = readFileSync(modulePath);
  modulePin = digest(moduleBytes);
  assert.equal(build.moduleSha256, modulePin);
  assert.equal(build.moduleBytes, moduleBytes.length);
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(moduleBytes));
  assert.deepEqual(imports.map(({ module, name, kind }) => `${module}.${name}:${kind}`).sort(),
    ['fd_read', 'fd_write', 'proc_exit'].map(name => `wasi_snapshot_preview1.${name}:function`));
  assert.deepEqual(reference(sample), { subtotalCents: 5400, paidCents: 2000, outstandingCents: 3400 });
  assert.deepEqual(ok(produce('receipt.json')), {
    status: 'produced', moduleSha256: modulePin, inputSha256: inputPin, result: reference(sample),
  });
  renameSync(join(producer, 'receipt.json'), receiptPath);
  renameSync(modulePath, archivedModule);
  assert.deepEqual(readdirSync(verifier), ['relocated.json']);
  assert.equal(existsSync(modulePath), false);
  const receiptBytes = readFileSync(receiptPath);
  original = JSON.parse(receiptBytes);
  assert.deepEqual(original.input, sample);
  assert.deepEqual(Buffer.from(original.module, 'base64'), moduleBytes);
  firstReplay = verify(receiptPath, inputPin);
  assert.deepEqual(ok(firstReplay), {
    status: 'match', contract: 'babylon.invoice-reconciliation/v1', moduleSha256: modulePin,
    inputSha256: inputPin, inputPinChecked: true, result: reference(sample),
  });
  assert.deepEqual(readFileSync(receiptPath), receiptBytes);
  console.log(`  WASI imports ${imports.map(({ name }) => name).join(', ')}`);
  console.log(`  result ${JSON.stringify(original.result)}`);
});

test('repeat build, byte-identical production and replay', () => {
  ok(call(producer, ['build', sdk, 'reconcile.wasm']));
  assert.deepEqual(readFileSync(modulePath), moduleBytes);
  ok(produce('repeat.json'));
  assert.deepEqual(readFileSync(join(producer, 'repeat.json')), readFileSync(receiptPath));
  const repeated = verify(receiptPath, inputPin);
  ok(repeated);
  assert.deepEqual(repeated, firstReplay);
  assert.equal(ok(verify(receiptPath)).inputPinChecked, false);
});

test('signed balance and integer boundaries against the independent oracle', () => {
  const maxLines = Array.from({ length: 8 }, () => ({ quantity: 1000, unitCents: 100000 }));
  const zero = [{ quantity: 1, unitCents: 0 }];
  for (const [id, input] of [
    ['max', { lines: maxLines, paidCents: 0 }],
    ['overpaid', { lines: zero, paidCents: 800000000 }],
    ['zero', { lines: zero, paidCents: 0 }],
  ]) {
    const text = encode(input);
    write(producer, `${id}.input.json`, text);
    const result = ok(produce(`${id}.receipt.json`, { input: `${id}.input.json` }));
    assert.deepEqual(result.result, reference(input));
    const relocated = join(verifier, `${id}.receipt.json`);
    renameSync(join(producer, `${id}.receipt.json`), relocated);
    assert.deepEqual(ok(verify(relocated, digest(text))).result, reference(input));
  }
});

test('forged result yields a distinct replay mismatch', () => {
  const forged = variant('forged-result', { result: { ...original.result, outstandingCents: 3399 } });
  fails(verify(forged, inputPin), 2, /^RESULT_MISMATCH: claimed .*3399.*replayed .*3400/u);
});

test('changed input, internal consistency and independent input commitment', () => {
  const input = { ...sample, paidCents: 2100 };
  const changedPin = digest(encode(input));
  const result = reference(input);
  const inconsistent = variant('stale-input-digest', { input });
  fails(verify(inconsistent, undefined, { runtime: missingRuntime }), 1, /^INPUT_INTEGRITY:/u);
  const staleResult = variant('stale-result', { input, inputSha256: changedPin });
  fails(verify(staleResult), 2, /^RESULT_MISMATCH:/u);
  const selfConsistent = variant('changed-input-and-result', { input, inputSha256: changedPin, result });
  assert.deepEqual(ok(verify(selfConsistent)), {
    status: 'match', contract: original.contract, moduleSha256: modulePin,
    inputSha256: changedPin, inputPinChecked: false, result,
  });
  fails(verify(selfConsistent, inputPin, { runtime: missingRuntime }), 3, /^INPUT_PIN:/u);
  assert.deepEqual(ok(verify(selfConsistent, changedPin)).result, result);
  console.log(`  replacement result ${JSON.stringify(result)}`);
});

test('changed module rejected even with a recomputed embedded digest', () => {
  // Add a valid custom section named x, leaving the compute function unchanged.
  const changed = Buffer.concat([moduleBytes, Buffer.from([0, 2, 1, 120])]);
  const module = changed.toString('base64');
  const changedPin = digest(changed);
  const stale = variant('stale-module-digest', { module });
  const rehashed = variant('rehashed-module', { module, moduleSha256: changedPin });
  fails(verify(stale, undefined, { runtime: missingRuntime }), 1, /^MODULE_INTEGRITY:/u);
  fails(verify(rehashed, undefined, { runtime: missingRuntime }), 3, /^MODULE_PIN:/u);
  write(producer, 'changed.wasm', changed);
  fails(produce('no-module-pin.json', { module: 'changed.wasm', runtime: missingRuntime }), 3, /^MODULE_PIN:/u);
  assert.equal(existsSync(join(producer, 'no-module-pin.json')), false);
});

test('pin arguments are mandatory and exact', () => {
  fails(call(verifier, ['verify', wasmtime, basename(receiptPath)]), 1, /^USAGE:/u);
  fails(verify(receiptPath, undefined, { pin: modulePin + '\n' }), 1, /^USAGE: Supply/u);
  fails(verify(receiptPath, inputPin.toUpperCase()), 1, /^USAGE: Expected input pin/u);
});

test('malformed and oversized receipts fail before runtime lookup', () => {
  const text = encode(original);
  const { version, ...rest } = original;
  for (const [id, bytes, diagnostic] of [
    ['schema', encode({ ...original, extra: true }), /^RECEIPT: Unexpected JSON fields/u],
    ['version', encode({ ...original, version: version + 1 }), /^RECEIPT: Unsupported/u],
    ['contract', encode({ ...original, contract: 'babylon.invoice-reconciliation/v2' }), /^RECEIPT: Unsupported/u],
    ['field-order', encode({ ...rest, version }), /^RECEIPT: Expected canonical/u],
    ['duplicate', text.replace('"version":1', '"version":2,"version":1'), /^RECEIPT: Expected canonical/u],
    ['wrong-type', text.replace('"outstandingCents":3400', '"outstandingCents":"3400"'), /^RECEIPT: Expected outstandingCents/u],
    ['crlf', text.replace('\n', '\r\n'), /^RECEIPT: Expected canonical/u],
    ['bom', '\ufeff' + text, /^RECEIPT: Invalid JSON/u],
    ['invalid-utf8', Buffer.from([0xff]), /^RECEIPT:/u],
    ['truncated', text.slice(0, 50), /^RECEIPT: Invalid JSON/u],
    ['oversized', Buffer.alloc(384 * 1024 + 1), /^RECEIPT: File exceeds size limit/u],
  ]) {
    const file = write(verifier, `invalid-${id}.json`, bytes);
    fails(verify(file, undefined, { runtime: missingRuntime }), 1, diagnostic);
  }
  const invalidEncoding = variant('base64-alias', { module: original.module + '\n' });
  fails(verify(invalidEncoding, undefined, { runtime: missingRuntime }), 1, /^MODULE: Invalid module encoding/u);
  const tooBig = variant('oversized-module', { module: Buffer.alloc(256 * 1024 + 1).toString('base64') });
  fails(verify(tooBig, undefined, { runtime: missingRuntime }), 1, /^MODULE: Invalid module .*size/u);
});

test('noncanonical or out-of-bounds input and oversized files produce no receipt', () => {
  for (const [id, bytes] of [
    ['no-lf', inputBytes.subarray(0, inputBytes.length - 1)],
    ['exponent', encode(sample).replace('"quantity":3', '"quantity":3e0')],
    ['negative-zero', encode(sample).replace('"paidCents":2000', '"paidCents":-0')],
    ['extra-field', encode({ ...sample, unexpected: null })],
    ['quantity-bound', encode({ lines: [{ quantity: 1001, unitCents: 0 }], paidCents: 0 })],
    ['unit-bound', encode({ lines: [{ quantity: 1, unitCents: 100001 }], paidCents: 0 })],
    ['too-many-lines', encode({ lines: Array(9).fill(sample.lines[0]), paidCents: 0 })],
    ['paid-bound', encode({ ...sample, paidCents: 800000001 })],
    ['large', Buffer.alloc(1025)],
  ]) {
    write(producer, id + '.input.json', bytes);
    fails(produce('invalid-output.json', { input: id + '.input.json', runtime: missingRuntime }), 1, /^INPUT:/u);
    assert.equal(existsSync(join(producer, 'invalid-output.json')), false);
  }
  write(producer, 'huge.wasm', Buffer.alloc(256 * 1024 + 1));
  fails(produce('invalid-output.json', { module: 'huge.wasm', runtime: missingRuntime }), 1, /^MODULE: File exceeds size limit/u);
  const header = Buffer.from('not a wasm module');
  write(producer, 'bad-header.wasm', header);
  fails(produce('invalid-output.json', { module: 'bad-header.wasm', pin: digest(header), runtime: missingRuntime }), 1,
    /^MODULE: Invalid core WASM header/u);
  assert.equal(existsSync(join(producer, 'invalid-output.json')), false);
});

test('exclusive output and failed runtime lookup leave files alone', () => {
  const repeat = join(producer, 'repeat.json');
  const before = readFileSync(repeat);
  fails(produce(basename(repeat)), 1, /^WRITE: EEXIST/u);
  assert.deepEqual(readFileSync(repeat), before);
  fails(call(producer, ['build', sdk, basename(modulePath)]), 1, /^BUILD: EEXIST/u);
  assert.deepEqual(readFileSync(modulePath), moduleBytes);
  fails(produce('missing-runtime.json', { runtime: missingRuntime }), 1, /^RUNTIME:/u);
  assert.equal(existsSync(join(producer, 'missing-runtime.json')), false);
});

test('tools require explicit absolute paths', () => {
  fails(call(producer, ['build', 'wasi-sdk', 'bad-sdk.wasm']), 1, /^BUILD: Expected an absolute WASI SDK directory path/u);
  assert.equal(existsSync(join(producer, 'bad-sdk.wasm')), false);
  fails(verify(receiptPath, inputPin, { runtime: 'wasmtime' }), 1, /^RUNTIME: Expected an absolute Wasmtime executable path/u);
});

function fixture(id, source) {
  const path = write(producer, id + '.c', source + '\n');
  const module = id + '.wasm';
  buildWasi(sdk, path, join(producer, module));
  const bytes = readFileSync(join(producer, module));
  return { bytes, module, pin: digest(bytes) };
}

test('inspection is inert and treats execution metadata as a claim', () => {
  const trap = fixture('trap', 'int main(void) { __builtin_trap(); }');
  const receipt = variant('trap', { module: trap.bytes.toString('base64'), moduleSha256: trap.pin });
  const report = ok(call(verifier, ['inspect', basename(receipt), trap.pin, inputPin]));
  assert.equal(report.status, 'inspected');
  assert.equal(report.inputPinChecked, true);
  assert.deepEqual(report.claimedResult, original.result);
  fails(verify(receipt, inputPin, trap), 1, /^RUNTIME: Wasmtime failed/u);
  fails(produce('trapped.json', trap), 1, /^RUNTIME: Wasmtime failed/u);
  assert.equal(existsSync(join(producer, 'trapped.json')), false);
  const metadata = { ...original.producerReportedExecution, platform: process.platform === 'linux' ? 'win32' : 'linux' };
  const relabeled = variant('relabeled-host', { producerReportedExecution: metadata });
  assert.deepEqual(ok(verify(relabeled, inputPin)).result, original.result);
});

test('runtime failure, limits and invalid guest outputs fail closed', () => {
  for (const [id, source, diagnostic] of [
    ['nonzero', 'int main(void) { return 7; }', /^RUNTIME: Wasmtime failed \(7\)/u],
    ['loop', 'int main(void) { volatile unsigned n = 0; for (;;) ++n; }', /^RUNTIME: Wasmtime failed/u],
    ['memory', 'volatile unsigned char large[17 * 1024 * 1024]; int main(void) { return large[0]; }', /^RUNTIME: Wasmtime failed/u],
    ['long-reply', `#include <stdio.h>\nint main(void) { return puts("${'x'.repeat(129)}") < 0; }`, /^RUNTIME: WASI reply exceeds 128 bytes/u],
    ['bad-reply', '#include <stdio.h>\nint main(void) { return puts("{\\"subtotalCents\\":5400,\\"paidCents\\":2000,\\"outstandingCents\\":3.4e3}") < 0; }',
      /^OUTPUT: Expected canonical JSON/u],
  ]) {
    fails(produce('failed.json', fixture(id, source)), 1, diagnostic);
    assert.equal(existsSync(join(producer, 'failed.json')), false);
  }
});

test('guest receives fixed argv, no preopens and no host environment marker', () => {
  const capabilities = fixture('capabilities', `
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wasi/api.h>
int main(int argc, char **argv) {
    __wasi_prestat_t preopen;
    if (argc != 1 || strcmp(argv[0], "babylon-reconciliation") != 0 ||
        __wasi_fd_prestat_get(3, &preopen) != __WASI_ERRNO_BADF ||
        getenv("BABYLON_RECONCILIATION_TEST_MARKER") != NULL) return 1;
    return puts(${JSON.stringify(encode(reference(sample)).trimEnd())}) < 0;
}`);
  assert.deepEqual(ok(produce('capabilities.json', capabilities)).result, reference(sample));
});

console.log(`${passes} checks passed across ${commands} CLI invocations`);
