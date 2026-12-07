import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  rmdirSync, statSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWasi } from './build.mjs';
import { absoluteToolPath, executablePath } from './files.mjs';
import { execute } from './runtime.mjs';

assert.equal(process.argv.length, 4, 'Usage: test.mjs <absolute-wasi-sdk-dir> <absolute-wasmtime-executable>');
const sdk = absoluteToolPath(process.argv[2], 'WASI SDK directory');
const wasmtime = executablePath(process.argv[3], 'Wasmtime executable');
const here = fileURLToPath(new URL('.', import.meta.url));
const sandbox = join(here, '.sandbox');
const cli = join(here, 'lookup.mjs');
mkdirSync(sandbox, { recursive: true });
assert(lstatSync(sandbox).isDirectory(), 'Expected a non-linked experiment .sandbox directory');
const output = mkdtempSync(join(sandbox, 'self-modifying-test-'));

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => JSON.stringify(value) + '\n';
const newWorkspace = label => mkdtempSync(join(sandbox, `self-modifying-${label}-`));
const active = work => join(work, 'active.json');
const modulePath = (work, id) => join(work, id + '.wasm');
let commands = 0;
let passes = 0;

function call(args, { cwd = output } = {}) {
  const record = join(output, String(++commands).padStart(2, '0'));
  const stdout = openSync(record + '.stdout', 'wx');
  const stderr = openSync(record + '.stderr', 'wx');
  let child;
  try {
    child = spawnSync(process.execPath, [cli, ...args], {
      cwd, shell: false, windowsHide: true, timeout: 60_000, stdio: ['ignore', stdout, stderr],
    });
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
  if (child.error) throw child.error;
  return { status: child.status, pid: child.pid, stdout: readFileSync(record + '.stdout', 'utf8'),
    stderr: readFileSync(record + '.stderr', 'utf8') };
}

function ok(run) {
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  return JSON.parse(run.stdout);
}

function fails(run, diagnostic) {
  assert.equal(run.status, 1, JSON.stringify(run));
  assert.equal(run.stdout, '');
  assert.match(run.stderr, diagnostic);
}

function test(name, action) {
  action();
  passes++;
  console.log(`PASS ${name}`);
}

function snapshot(path) {
  const { dev, ino, mtimeMs } = statSync(path);
  return { dev, ino, mtimeMs, digest: sha256(readFileSync(path)) };
}

function unchanged(work, action) {
  const before = snapshot(active(work));
  const entries = readdirSync(work);
  action();
  assert.deepEqual(snapshot(active(work)), before);
  assert.deepEqual(readdirSync(work), entries);
}

const demo = newWorkspace('accepted');
const repeat = newWorkspace('rebuild');
const ids = ['linear-v1', 'binary-v1'];
const pins = [];
const pristine = [];
const results = [63, 62, 61, 60, -1, -1, 32, 0, -1];
const proposal = { version: 1, from: 'linear-v1', to: 'binary-v1', workload: 'late-lookups-v1',
  objective: 'fewer-comparisons', observedComparisons: 476 };
const fixedArgs = (command, work, pair = pins) => [command, work, ...pair];
const runtimeArgs = (command, work, pair = pins, runtime = wasmtime) => [command, runtime, work, ...pair];

test('two fresh builds reproduce distinct pinned WASI modules', () => {
  for (const id of ids) {
    const cmd = work => ['build', sdk, work, id];
    const first = ok(call(cmd(demo)));
    const second = ok(call(cmd(repeat)));
    const bytes = readFileSync(modulePath(demo, id));
    const pin = sha256(bytes);
    assert.equal(first.moduleBytes, bytes.length);
    assert.equal(first.moduleSha256, pin);
    assert.deepEqual(second, first);
    assert.deepEqual(readFileSync(modulePath(repeat, id)), bytes);
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes));
    assert.deepEqual(imports.map(({ module, name, kind }) => `${module}.${name}:${kind}`).sort(),
      ['fd_read', 'fd_write', 'proc_exit'].map(name => `wasi_snapshot_preview1.${name}:function`));
    pins.push(pin);
    pristine.push(bytes);
  }
  assert.notEqual(...pins);
  const original = snapshot(modulePath(demo, ids[0]));
  fails(call(['build', sdk, demo, ids[0]]), /EEXIST/);
  assert.deepEqual(snapshot(modulePath(demo, ids[0])), original);
});

test('the compiled guest emits a bounded, measured proposal in its own stdout', () => {
  const direct = (mode, values, targets) => {
    const fields = Buffer.alloc(4 * (3 + values.length + targets.length));
    for (const [i, value] of [mode, values.length, targets.length, ...values, ...targets].entries()) {
      fields.writeInt32LE(value, i * 4);
    }
    return Buffer.concat([Buffer.from('BLK1'), fields]);
  };
  const values = Array.from({ length: 64 }, (_, i) => (i - 32) * 2);
  const targets = [62, 60, 58, 56, 64, 61, 0, -64, -65];
  const wire = direct(1, values, targets);
  const replay = (bytes, input) => execute(wasmtime, output, bytes, input);
  const linear = replay(pristine[0], wire);
  const binary = replay(pristine[1], wire);
  assert.equal(linear, 'BABYLON-LOOKUP 1 476 63 62 61 60 -1 -1 32 0 -1\n' +
    'BABYLON-CHANGE 1 linear-v1 binary-v1 late-lookups-v1 fewer-comparisons 476\n');
  assert.equal(binary, 'BABYLON-LOOKUP 1 48 63 62 61 60 -1 -1 32 0 -1\n');
  assert.equal(replay(pristine[0], direct(0, values, targets)), linear.split('\n')[0] + '\n');
  assert.equal(replay(pristine[0], direct(1, [0], [0, 1])), 'BABYLON-LOOKUP 1 2 0 -1\n');
  assert.equal(replay(pristine[0], direct(1, values, [64, 60])), 'BABYLON-LOOKUP 1 127 -1 62\n');
  assert.match(replay(pristine[0], direct(1, values, [64, 64])), /fewer-comparisons 128\n$/);
  const max = direct(0, values, Array(16).fill(64));
  assert.equal(replay(pristine[0], max), 'BABYLON-LOOKUP 1 1024' + ' -1'.repeat(16) + '\n');
  for (const invalid of [direct(1, [2, 2], [2]), direct(2, [], [0]), direct(0, [], []),
    direct(0, [], Array(17).fill(1)), Buffer.concat([max, Buffer.from([0])])]) {
    assert.throws(() => replay(pristine[0], invalid), /Wasmtime failed/);
  }
});

const immutablePaths = ['lookup.mjs', 'runtime.mjs', 'files.mjs', 'build.mjs'].map(file => join(here, file));
immutablePaths.push(...ids.map(id => modulePath(demo, id)));
const immutable = immutablePaths.map(snapshot);
let initial;
let earlier;
let applied;
let later;

test('exclusive initialization, inert inspection and run leave revision 0 intact', () => {
  initial = ok(call(fixedArgs('init', demo))).checkpoint;
  assert.equal(initial.revision, 0);
  assert.equal(initial.previous, null);
  unchanged(demo, () => {
    fails(call(fixedArgs('init', demo)), /EEXIST/);
    assert.deepEqual(ok(call(fixedArgs('inspect', demo))).checkpoint, initial);
    earlier = call(runtimeArgs('run', demo), { cwd: demo });
    const ran = ok(earlier);
    assert.deepEqual(ran.module, initial.active);
    assert.deepEqual(ran.results, results);
    assert.equal(ran.comparisons, 476);
    assert.deepEqual(ran.proposal, proposal);
    fails(call(fixedArgs('rollback', demo)), /TRANSITION/);
  });
});

test('explicit adaptation persists the binary module for a fresh process', () => {
  const decision = call(runtimeArgs('adapt', demo));
  applied = ok(decision);
  assert.equal(applied.status, 'applied');
  assert.equal(applied.fixtures, 5);
  assert.equal(applied.checkpoint.revision, 1);
  assert.deepEqual(applied.checkpoint.previous, initial.active);
  assert.deepEqual(applied.proposal, proposal);
  assert.equal(applied.baselineComparisons, 476);
  assert.equal(applied.candidateComparisons, 48);
  assert.equal(readFileSync(active(demo), 'utf8'), encode(applied.checkpoint));
  later = call(runtimeArgs('run', demo), { cwd: repeat });
  const ran = ok(later);
  assert.equal(new Set([earlier.pid, decision.pid, later.pid]).size, 3);
  assert.equal(ran.revision, 1);
  assert.deepEqual(ran.module, applied.checkpoint.active);
  assert.deepEqual(ran.results, results);
  assert.equal(ran.comparisons, 48);
  assert.equal(ran.proposal, null);
  assert.deepEqual(immutablePaths.map(snapshot), immutable);
  unchanged(demo, () => fails(call(runtimeArgs('adapt', demo)), /TRANSITION/));
});

test('explicit rollback persists the original pinned module for another fresh process', () => {
  const rollback = call(fixedArgs('rollback', demo));
  const restored = ok(rollback).checkpoint;
  assert.equal(restored.revision, 2);
  assert.deepEqual(restored.active, initial.active);
  assert.deepEqual(restored.previous, applied.checkpoint.active);
  assert.equal(readFileSync(active(demo), 'utf8'), encode(restored));
  const fresh = call(runtimeArgs('run', demo));
  assert.equal(new Set([later.pid, rollback.pid, fresh.pid]).size, 3);
  assert.deepEqual(ok(fresh), { ...ok(earlier), revision: 2 });
  assert.deepEqual(immutablePaths.map(snapshot), immutable);
  unchanged(demo, () => {
    fails(call(runtimeArgs('adapt', demo)), /TRANSITION/);
    fails(call(fixedArgs('rollback', demo)), /TRANSITION/);
  });
});

const linearSource = readFileSync(join(here, 'linear.c'), 'utf8');
const binarySource = readFileSync(join(here, 'binary.c'), 'utf8');
const quietLinear = linearSource.split('static const char *proposal')[0] +
  'int main(void) { return run_lookup(linear_search, NULL); }\n';
const runaway = 'int main(void) { volatile unsigned tick = 0; for (;;) ++tick; }\n';

function fixture(work, id, text) {
  const source = join(work, 'fixture.c');
  copyFileSync(join(here, 'lookup.h'), join(work, 'lookup.h'));
  writeFileSync(source, text, { flag: 'wx' });
  const output = modulePath(work, id);
  const build = buildWasi(sdk, source, output);
  const pin = sha256(readFileSync(output));
  assert.equal(build.moduleSha256, pin);
  return pin;
}

function setup(label, source, position = 1) {
  const work = newWorkspace(label);
  const pair = ids.map((id, i) => {
    if (source !== undefined && position === i) return fixture(work, id, source);
    writeFileSync(modulePath(work, id), pristine[i], { flag: 'wx' });
    return pins[i];
  });
  ok(call(fixedArgs('init', work, pair)));
  return { work, pair };
}

function reject(label, source, diagnostic, position = 1) {
  const { work, pair } = setup(label, source, position);
  unchanged(work, () => {
    fails(call(runtimeArgs('adapt', work, pair)), diagnostic);
    assert.equal(ok(call(fixedArgs('inspect', work, pair))).checkpoint.revision, 0);
  });
}

test('a pinned, type-valid wrong result fails the reference oracle', () => {
  reject('wrong', binarySource.replace('if (value == target) return (int)mid;', 'if (value == target) return -1;'),
    /ORACLE: binary-v1 returned a wrong lookup result/);
});

test('a pinned candidate with equal comparison count is declined', () => {
  reject('equal', quietLinear, /NO_IMPROVEMENT: 476 -> 476/);
});

test('the host declines a missing, malformed or unapproved guest proposal', () => {
  reject('quiet', quietLinear, /NO_PROPOSAL/, 0);
  reject('malformed', linearSource.replace('BABYLON-CHANGE 1', 'BABYLON-CHANGE 01'), /PROPOSAL: invalid canonical/, 0);
  reject('unapproved', linearSource.replace('binary-v1', 'unknown-v1'), /PROPOSAL: unapproved transition/, 0);
});

test('a pinned candidate with a malformed lookup reply is declined', () => {
  reject('bad-reply', binarySource.replace('return run_lookup(binary_search, NULL);',
    'return write_reply("extra\\n", 6) || run_lookup(binary_search, NULL);'), /REPLY:/);
});

test('module and checkpoint tampering fail independently of manifest-supplied hashes', () => {
  const { work } = setup('tampered');
  const changed = Buffer.concat([pristine[1], Buffer.from([0, 2, 1, 0x78])]);
  writeFileSync(modulePath(work, ids[1]), changed);
  unchanged(work, () => fails(call(runtimeArgs('adapt', work)), /MODULE_PIN: binary-v1/));
  const checkpoint = JSON.parse(readFileSync(active(work), 'utf8'));
  const claimed = { ...checkpoint, revision: 1,
    active: { id: ids[1], sha256: sha256(changed) }, previous: checkpoint.active };
  writeFileSync(active(work), encode(claimed));
  unchanged(work, () => fails(call(runtimeArgs('run', work)), /CHECKPOINT:/));
  writeFileSync(active(work), encode({ ...checkpoint, revision: 1 }));
  unchanged(work, () => fails(call(fixedArgs('inspect', work)), /CHECKPOINT:/));
  writeFileSync(active(work), JSON.stringify(checkpoint, null, 2) + '\n');
  unchanged(work, () => fails(call(fixedArgs('inspect', work)), /CHECKPOINT:/));
  writeFileSync(active(work), encode(checkpoint));
  writeFileSync(modulePath(work, ids[0]), Buffer.concat([pristine[0], Buffer.from([0, 2, 1, 0x78])]));
  unchanged(work, () => fails(call(fixedArgs('inspect', work)), /MODULE_PIN: linear-v1/));
  writeFileSync(modulePath(work, ids[1]), pristine[1]);
  writeFileSync(active(work), encode(applied.checkpoint));
  unchanged(work, () => fails(call(fixedArgs('rollback', work)), /MODULE_PIN: linear-v1/));
});

test('runaway execution fails safely and inspection never launches the guest', () => {
  reject('runaway-candidate', runaway, /RUNTIME: Wasmtime failed/);
  const { work, pair } = setup('runaway-active', runaway, 0);
  unchanged(work, () => {
    assert.equal(ok(call(fixedArgs('inspect', work, pair))).status, 'inspected');
    fails(call(runtimeArgs('run', work, pair)), /RUNTIME: Wasmtime failed/);
  });
});

test('a held exclusive change lock prevents writers and leaves readers active', () => {
  const { work } = setup('locked');
  const lock = join(work, '.change-lock');
  mkdirSync(lock);
  try {
    unchanged(work, () => {
      fails(call(runtimeArgs('adapt', work)), /LOCKED/);
      fails(call(fixedArgs('init', work)), /LOCKED/);
      fails(call(fixedArgs('rollback', work)), /LOCKED/);
      assert.equal(ok(call(runtimeArgs('run', work))).comparisons, 476);
    });
  } finally {
    rmdirSync(lock);
  }
});

test('state commands reject directories outside the experiment scratch namespace', () => {
  fails(call(fixedArgs('init', here)), /WORKSPACE:/);
});

test('build and execution require explicit absolute tool paths', () => {
  const work = newWorkspace('tool-paths');
  fails(call(['build', 'wasi-sdk', work, ids[0]]), /Expected an absolute WASI SDK directory path/);
  assert.deepEqual(readdirSync(work), []);
  unchanged(demo, () => {
    fails(call(runtimeArgs('run', demo, pins, 'wasmtime')), /Expected an absolute Wasmtime executable path/);
    fails(call(runtimeArgs('adapt', demo, pins, 'wasmtime')), /Expected an absolute Wasmtime executable path/);
  });
});

console.log(`${passes} checks passed across ${commands} CLI processes`);
