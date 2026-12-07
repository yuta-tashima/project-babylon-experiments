import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

assert.equal(process.argv.length, 4, 'Usage: node test.mjs <absolute-wasi-sdk> <absolute-wasmtime>');
const [sdk, wasmtime] = process.argv.slice(2);
for (const path of [sdk, wasmtime]) {
  assert(isAbsolute(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]/iu.test(path)),
    'Supply absolute paths to the trusted local tools');
}
const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, 'distribute.mjs');
const sandbox = join(here, '.sandbox');
if (!existsSync(sandbox)) mkdirSync(sandbox);
assert(lstatSync(sandbox).isDirectory(), 'Use a non-linked .sandbox directory');
const newWork = label => mkdtempSync(join(sandbox, `distributed-${label}-`));
const evidence = newWork('test');
console.log(`Command output in .sandbox/${basename(evidence)}/`);

const encode = value => JSON.stringify(value) + '\n';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const put = (path, bytes) => writeFileSync(path, bytes, { flag: 'wx' });
const aggregatePath = work => join(work, 'aggregate.json');
let calls = 0;
let passes = 0;

function call(args, cwd = evidence) {
  const prefix = join(evidence, String(++calls).padStart(2, '0'));
  const argv = [process.execPath, cli, ...args];
  const stdout = openSync(prefix + '.stdout', 'wx');
  const stderr = openSync(prefix + '.stderr', 'wx');
  let child;
  try {
    child = spawnSync(argv[0], argv.slice(1), {
      cwd, windowsHide: true, shell: false, stdio: ['ignore', stdout, stderr], timeout: 60_000,
      env: { ...process.env, TMP: cwd, TEMP: cwd, TMPDIR: cwd },
    });
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
  const status = child.status ?? child.error?.code ?? child.signal;
  if (child.error) throw child.error;
  return { status, pid: child.pid, stdout: readFileSync(prefix + '.stdout', 'utf8'),
    stderr: readFileSync(prefix + '.stderr', 'utf8') };
}

function ok(command) {
  assert.equal(command.status, 0, command.stderr);
  assert.equal(command.stderr, '');
  return command.stdout ? JSON.parse(command.stdout) : undefined;
}

function fails(command, message) {
  assert.equal(command.status, 1, JSON.stringify(command));
  assert.equal(command.stdout, '');
  assert.match(command.stderr, message);
}

function test(label, check) {
  check();
  console.log(`PASS ${++passes} ${label}`);
}

// Independent generator and full-dataset oracle. This code never imports the coordinator.
function records(count) {
  return Array.from({ length: count }, (_, i) => {
    if (i === 0) return 0;
    if (i + 1 === count) return 1_000_000;
    return Number((BigInt(i) * 1_664_525n + 1_013_904_223n) % (2n ** 32n) % 1_000_001n);
  });
}

function oracle(values) {
  let sum = 0n;
  let sumSquares = 0n;
  for (const number of values) {
    const value = BigInt(number);
    sum += value;
    sumSquares += value * value;
  }
  const ordered = values.toSorted((a, b) => a - b);
  return { count: values.length, sum: Number(sum), sumSquares: Number(sumSquares),
    min: ordered[0] ?? null, max: ordered.at(-1) ?? null };
}

function logged(work) {
  return read(join(work, 'evidence.json'));
}

const build = newWork('build');
const repeat = newWork('rebuild');
const single = newWork('single');
const demo = newWork('demo');
const num = 4096;
const expected = oracle(records(num));
assert.deepEqual(expected, { count: 4096, sum: 2045890202, sumSquares: 1363372001835272, min: 0, max: 1000000 });
let pin;

function run(work, n, shards, parallel, mode = 'normal', modulePin = pin, runtime = wasmtime) {
  return call(['run', runtime, work, build, modulePin, String(n), String(shards), String(parallel), mode]);
}

test('two fresh C builds reproduce the module hash and use only the declared WASI imports', () => {
  const first = ok(call(['build', sdk, build]));
  const second = ok(call(['build', sdk, repeat]));
  const modulePath = join(build, 'aggregate.wasm');
  const wasm = readFileSync(modulePath);
  pin = sha(wasm);
  assert.deepEqual(first, { moduleBytes: wasm.length, moduleSha256: pin });
  assert.deepEqual(second, first);
  assert.deepEqual(readFileSync(join(repeat, 'aggregate.wasm')), wasm);
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(wasm));
  assert.deepEqual(imports.map(({ module, name, kind }) => `${module}.${name}:${kind}`).sort(),
    ['fd_read', 'fd_write', 'proc_exit'].map(name => `wasi_snapshot_preview1.${name}:function`));
  fails(call(['build', sdk, build]), /EEXIST/);
  assert.deepEqual(readFileSync(modulePath), wasm);
  assert.deepEqual(readdirSync(build), ['aggregate.wasm']);
  console.log(`  Module ${wasm.length} bytes ${pin}`);
});

test('single worker and one maximal shard match the independent full-dataset integer oracle', () => {
  const command = run(single, num, 1, 1);
  assert.deepEqual(ok(command), { result: expected, oracleChecks: 1, verificationWasiRuns: 0 });
  const trace = logged(single);
  assert.equal(trace.coordinatorPid, command.pid);
  assert.notEqual(trace.attempts[0].pid, command.pid);
  assert.deepEqual(trace.collectionOrder, ['shard-00']);
  assert.equal(read(join(single, trace.attempts[0].directory, 'task.json')).input.values.length, num);
  assert.equal(read(aggregatePath(single)).datasetSha256, sha(encode(records(num))));
});

test('overlap, reversed receipt order and one retry reproduce identical aggregate bytes', () => {
  const command = run(demo, num, 4, 2, 'demo');
  assert.deepEqual(ok(command), { result: expected, oracleChecks: 4, verificationWasiRuns: 0 });
  assert.deepEqual(readFileSync(aggregatePath(demo)), readFileSync(aggregatePath(single)));
  const trace = logged(demo);
  const [first, second, failed, fourth, retry] = trace.attempts;
  assert.equal(trace.coordinatorPid, command.pid);
  assert.equal(trace.attempts.length, 5);
  assert(trace.attempts.every(event => event.pid > 0));
  assert.equal(new Set([command.pid, ...trace.attempts.map(event => event.pid)]).size, 6);
  assert.equal(new Set(trace.attempts.map(event => event.directory)).size, 5);
  assert(first.startedUs < second.startedUs && second.startedUs < second.endedUs);
  assert(second.endedUs <= second.acceptedUs && second.acceptedUs <= trace.gateReleasedUs);
  assert(trace.gateReleasedUs < first.endedUs && first.endedUs <= first.acceptedUs);
  assert.deepEqual(trace.collectionOrder, ['shard-01', 'shard-00', 'shard-03', 'shard-02']);
  assert.equal(failed.status, 1);
  assert.match(failed.error, /^TASK_FORMAT/);
  assert(!existsSync(join(demo, failed.directory, 'receipt.json')));
  assert.equal(retry.attempt, 2);
  assert.equal(retry.shardId, failed.shardId);
  assert(retry.startedUs > fourth.acceptedUs);
  assert.equal(trace.oracleChecks, 4);
  assert.equal(trace.verificationWasiRuns, 0);
  const good = [first, second, retry, fourth];
  let offset = 0;
  for (const event of good) {
    const work = join(demo, event.directory);
    const taskBytes = readFileSync(join(work, 'task.json'));
    const task = JSON.parse(taskBytes);
    assert.equal(task.input.offset, offset);
    assert.equal(task.input.shardId, event.shardId);
    assert.deepEqual(task.input.values, records(num).slice(offset, offset + task.input.values.length));
    offset += task.input.values.length;
    const receipt = join(work, 'receipt.json');
    assert.equal(read(receipt).taskSha256, sha(taskBytes));
    assert.deepEqual(read(receipt).result, oracle(task.input.values));
    assert.deepEqual(readFileSync(receipt), readFileSync(join(demo, 'receipts', `${event.shardId}.json`)));
  }
  assert.equal(offset, num);
  console.log(`  Demo .sandbox/${basename(demo)}/, aggregate SHA-256 ${sha(readFileSync(aggregatePath(demo)))}`);
});

test('one worker slot and two worker slots produce identical receipts with the same partition', () => {
  const work = newWork('serial');
  assert.deepEqual(ok(run(work, num, 4, 1)), { result: expected, oracleChecks: 4, verificationWasiRuns: 0 });
  const trace = logged(work);
  assert.deepEqual(trace.collectionOrder, ['shard-00', 'shard-01', 'shard-02', 'shard-03']);
  assert.equal(trace.attempts.length, 4);
  for (const id of trace.collectionOrder) {
    assert.deepEqual(readFileSync(join(work, 'receipts', `${id}.json`)), readFileSync(join(demo, 'receipts', `${id}.json`)));
  }
  assert.deepEqual(readFileSync(aggregatePath(work)), readFileSync(aggregatePath(demo)));
});

test('empty, sparse, singleton, endpoints, uneven and maximum-shard cases agree with the oracle', () => {
  for (const [n, shards, parallel] of [[0, 1, 1], [0, 4, 2], [1, 4, 2], [2, 1, 1], [17, 4, 1], [31, 16, 4]]) {
    const work = newWork('edge');
    const output = ok(run(work, n, shards, parallel));
    assert.deepEqual(output.result, oracle(records(n)));
    assert.equal(output.oracleChecks, shards);
    const trace = logged(work);
    const inputs = trace.attempts.map(({ directory }) => read(join(work, directory, 'task.json')).input);
    assert.equal(inputs.length, shards);
    assert.deepEqual(inputs.flatMap(input => input.values), records(n));
    let offset = 0;
    for (const input of inputs) {
      assert.equal(input.offset, offset);
      offset += input.values.length;
    }
    if (parallel === 1) {
      for (let i = 1; i < trace.attempts.length; i++) {
        assert(trace.attempts[i - 1].endedUs < trace.attempts[i].startedUs);
      }
    }
  }
});

const sourceReceipts = () => readdirSync(join(demo, 'receipts'))
  .map(name => readFileSync(join(demo, 'receipts', name), 'utf8'));
function collectFixture(wires) {
  const work = newWork('collect');
  const folder = join(work, 'receipts');
  mkdirSync(folder);
  wires.forEach((wire, index) => put(join(folder, `copy-${index}.json`), wire));
  return { work, collect: () => call(['collect', work, build, pin, String(num), '4']) };
}

function rewrittenReceipt(wire, change, rehash = true) {
  const receipt = JSON.parse(wire);
  const { receiptSha256, ...claim } = receipt;
  change(claim);
  return encode({ ...claim, receiptSha256: rehash ? sha(encode(claim)) : receiptSha256 });
}

test('fresh collector verifies relocated receipts in reversed order and publishes once', () => {
  const fixture = collectFixture(sourceReceipts().reverse());
  assert.deepEqual(ok(fixture.collect()), { result: expected, oracleChecks: 4, verificationWasiRuns: 0 });
  assert.deepEqual(readFileSync(aggregatePath(fixture.work)), readFileSync(aggregatePath(demo)));
  fails(fixture.collect(), /EEXIST/);
  assert.deepEqual(readFileSync(aggregatePath(fixture.work)), readFileSync(aggregatePath(demo)));
});

test('collector rejects missing, duplicate and unexpected shard IDs with no aggregate', () => {
  const wires = sourceReceipts();
  for (const [claims, diagnostic] of [
    [wires.slice(1), /MISSING_RECEIPT: shard-00/],
    [[...wires, wires[0]], /DUPLICATE_RECEIPT: shard-00/],
    [[...wires, rewrittenReceipt(wires[0], claim => { claim.shardId = 'shard-15'; })], /UNEXPECTED_RECEIPT: shard-15/],
  ]) {
    const fixture = collectFixture(claims);
    fails(fixture.collect(), diagnostic);
    assert(!existsSync(aggregatePath(fixture.work)));
  }
});

test('collector rejects plausible wrong results, stale digests, wrong identity and noncanonical receipts', () => {
  const [wire, ...others] = sourceReceipts();
  const wrongSum = claim => { claim.result.sum += 1; };
  for (const [changed, diagnostic] of [
    [rewrittenReceipt(wire, wrongSum), /WRONG_RESULT/],
    [rewrittenReceipt(wire, wrongSum, false), /RECEIPT_INTEGRITY/],
    [rewrittenReceipt(wire, claim => { claim.taskSha256 = '0'.repeat(64); }), /RECEIPT_IDENTITY/],
    [rewrittenReceipt(wire, claim => { claim.inputSha256 = '0'.repeat(64); }), /RECEIPT_IDENTITY/],
    [rewrittenReceipt(wire, claim => { claim.moduleSha256 = '0'.repeat(64); }), /RECEIPT_IDENTITY/],
    [wire.replace('"version":1', '"version":1,"version":1'), /RECEIPT_FORMAT/],
    [wire + ' '.repeat(1024), /RECEIPT_FORMAT: File exceeds size limit/],
  ]) {
    const fixture = collectFixture([changed, ...others]);
    fails(fixture.collect(), diagnostic);
    assert(!existsSync(aggregatePath(fixture.work)));
  }
});

test('a fresh worker accepts the envelope with externally supplied identities and rejects modified tasks', () => {
  const original = readFileSync(join(demo, 'shard-00-attempt-1', 'task.json'), 'utf8');
  const inputPin = JSON.parse(original).inputSha256;
  const taskPin = sha(original);
  function worker(wire, taskSha256 = taskPin, runtime = wasmtime) {
    const work = join(newWork('worker'), 'shard-00-attempt-1');
    mkdirSync(work);
    put(join(work, 'task.json'), wire);
    const command = call(['worker', runtime, pin, 'shard-00', inputPin, taskSha256, 'go', 'normal'], work);
    return { command, work, receipt: join(work, 'receipt.json') };
  }
  const fresh = worker(original);
  ok(fresh.command);
  assert.deepEqual(readFileSync(fresh.receipt), readFileSync(join(demo, 'receipts', 'shard-00.json')));
  const duplicate = call(['worker', wasmtime, pin, 'shard-00', inputPin, taskPin, 'go', 'normal'], fresh.work);
  fails(duplicate, /EEXIST/);
  assert.deepEqual(readFileSync(fresh.receipt), readFileSync(join(demo, 'receipts', 'shard-00.json')));
  const relative = worker(original, taskPin, 'wasmtime');
  fails(relative.command, /absolute Wasmtime executable path/);
  assert(!existsSync(relative.receipt));
  const changed = change => {
    const task = JSON.parse(original);
    change(task);
    return encode(task);
  };
  const appendSection = task => { task.module = Buffer.concat([Buffer.from(task.module, 'base64'),
    Buffer.from([0, 2, 1, 120])]).toString('base64'); };
  const changeInput = task => { task.input.values[0] = 1; };
  for (const [wire, diagnostic, expectedTask] of [
    [changed(appendSection), /MODULE_INTEGRITY/],
    [changed(task => { appendSection(task); task.moduleSha256 = sha(Buffer.from(task.module, 'base64')); }), /MODULE_PIN/],
    [changed(changeInput), /INPUT_INTEGRITY/],
    [changed(task => { changeInput(task); task.inputSha256 = sha(encode(task.input)); }), /INPUT_IDENTITY/],
    [changed(task => { task.input.values[0] = 1_000_001; }), /TASK_INPUT/],
    [changed(task => { task.module += ' '; }), /MODULE_FORMAT/],
    ['\uFEFF' + original, /TASK_FORMAT/],
    [original.replace('"version":1', '"version":1,"version":1'), /TASK_FORMAT/],
    [original + ' '.repeat(384 * 1024), /TASK_FORMAT: File exceeds size limit/],
    [original, /TASK_IDENTITY/, '0'.repeat(64)],
  ]) {
    const attempt = worker(wire, expectedTask);
    fails(attempt.command, diagnostic);
    assert(!existsSync(attempt.receipt));
  }
});

test('coordinator rejects an incorrect module pin or record bound before dispatch', () => {
  const work = newWork('rejected');
  fails(run(work, 50, 4, 2, 'normal', '0'.repeat(64)), /MODULE_PIN/);
  fails(run(work, 4097, 4, 2), /USAGE: records/);
  assert.deepEqual(readdirSync(work), []);
});

test('runtime and SDK paths must be absolute and workspace writes stay under the local sandbox', () => {
  const work = newWork('paths');
  fails(call(['build', 'wasi-sdk', work]), /absolute WASI SDK directory path/);
  fails(run(work, 10, 1, 1, 'normal', pin, 'wasmtime'), /absolute Wasmtime executable path/);
  fails(run(work, 10, 1, 1, 'normal', pin, work), /regular file for Wasmtime executable/);
  fails(call(['build', sdk, sandbox]), /WORKSPACE/);
  assert.deepEqual(readdirSync(work), []);
});

test('a competing lock or existing output prevents dispatch without changing results', () => {
  const work = newWork('locked');
  mkdirSync(join(work, '.lock'));
  fails(run(work, 10, 1, 1), /EEXIST/);
  assert.deepEqual(readdirSync(work), ['.lock']);
  const bytes = readFileSync(aggregatePath(demo));
  const trace = readFileSync(join(demo, 'evidence.json'));
  const entries = readdirSync(demo);
  fails(run(demo, num, 4, 2, 'demo'), /WORKSPACE/);
  assert.deepEqual(readdirSync(demo), entries);
  assert.deepEqual(readFileSync(aggregatePath(demo)), bytes);
  assert.deepEqual(readFileSync(join(demo, 'evidence.json')), trace);
});

test('one-unit Wasmtime fuel traps on both attempts and publishes no receipt or aggregate', () => {
  const work = newWork('fuel');
  fails(run(work, 10, 1, 1, 'low-fuel'), /MISSING_RECEIPT after retry[\s\S]*all fuel consumed/);
  const trace = logged(work);
  assert.equal(trace.attempts.length, 2);
  for (const [i, event] of trace.attempts.entries()) {
    assert.equal(event.attempt, i + 1);
    assert.equal(event.status, 1);
    assert.match(event.error, /wasm trap: all fuel consumed/);
    assert(!existsSync(join(work, event.directory, 'receipt.json')));
  }
  assert.deepEqual(trace.collectionOrder, []);
  assert.equal(trace.oracleChecks, 0);
  assert.deepEqual(readdirSync(join(work, 'receipts')), []);
  assert(!existsSync(aggregatePath(work)));
});

console.log(`${passes} checks passed across ${calls} CLI invocations`);
