import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, statSync, writeFileSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODULE_BYTES, sha256 } from './files.mjs';

if (process.argv.length !== 5) throw new Error('Usage: test.mjs <absolute-wasi-sdk-dir> <absolute-rustc> <absolute-wasmtime>');
const [sdk, rustc, wasmtime] = process.argv.slice(2);

const here = fileURLToPath(new URL('.', import.meta.url));
const order = join(here, 'order.mjs');
const hostFiles = [order, join(here, 'files.mjs')];
const buildScript = join(here, 'build.mjs');
const sandbox = resolve(here, '..', '.sandbox');
mkdirSync(sandbox, { recursive: true });
const work = mkdtempSync(join(sandbox, 'modular-order-test-'));
console.log(`Test output: ${relative(resolve(here, '..'), work)}`);

let commandCount = 0;
let passed = 0;

function cli(script, ...args) {
  const prefix = join(work, String(++commandCount).padStart(2, '0'));
  const stdoutPath = prefix + '.stdout';
  const stderrPath = prefix + '.stderr';
  const stdout = openSync(stdoutPath, 'wx');
  const stderr = openSync(stderrPath, 'wx');
  let result;
  try {
    result = spawnSync(process.execPath, [script, ...args], {
      cwd: work, stdio: ['ignore', stdout, stderr], timeout: 45_000, windowsHide: true,
      env: { ...process.env, BABYLON_ORDER_TEST_SECRET: 'present-only-on-host' },
    });
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
  if (result.error) throw result.error;
  writeFileSync(prefix + '.status', String(result.status) + '\n');
  return {
    status: result.status,
    stdout: readFileSync(stdoutPath, 'utf8'),
    stderr: readFileSync(stderrPath, 'utf8'),
  };
}

function success(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function failure(result, message) {
  assert.equal(result.status, 1, JSON.stringify(result));
  assert.equal(result.stdout, '');
  assert.match(result.stderr, message);
}

function check(name, test) {
  test();
  passed++;
  console.log(`PASS ${name}`);
}

function snapshot(path) {
  const { ino, mtimeNs } = statSync(path, { bigint: true });
  return { sha256: sha256(readFileSync(path)), ino, mtimeNs };
}

function build(id, source, tool = sdk) {
  const path = join(work, id + '.wasm');
  assert.equal(existsSync(path), false, `${id} must be a fresh build`);
  const result = success(cli(buildScript, tool, source, path));
  const digest = snapshot(path).sha256;
  assert.equal(result.trustedSha256, digest);
  assert.equal(result.moduleBytes, statSync(path).size);
  console.log(`  ${id}.wasm ${result.moduleBytes} bytes SHA-256 ${digest}`);
  return { id, path, digest };
}

function manifest(name, modules, header = 'BABYLON-ORDER-MANIFEST 1\ninterface 1\n') {
  const file = join(work, name + '.manifest');
  const records = modules.map(({ id, digest }, index) => `${index === 0 ? 'subtotal' : 'discount'} ${id} ${digest}\n`);
  writeFileSync(file, header + records.join(''), { flag: 'wx' });
  return { file, pins: modules.map(({ id, digest }) => `${id}=${digest}`) };
}

function run({ file, pins }, quantity = '3', unit = '1200') {
  return cli(order, 'run', wasmtime, file, quantity, unit, ...pins);
}

function inspect({ file, pins }) {
  return cli(order, 'inspect', file, ...pins);
}

function total(pipeline, cents, ...stageResults) {
  const result = success(run(pipeline));
  assert.deepEqual(result, {
    totalCents: cents,
    stages: stageResults.map(([id, cents]) => ({ id, cents })),
  });
  console.log(`  ${JSON.stringify(result)}`);
}

function cFixture(id, source) {
  const file = join(work, id + '.c');
  writeFileSync(file, source + '\n', { flag: 'wx' });
  return build(id, file);
}

const hostBefore = hostFiles.map(snapshot);
const subtotal = build('subtotal', join(here, 'modules/subtotal.c'));
const ten = build('ten-percent', join(here, 'modules/ten-percent.c'));
const subtotalBefore = snapshot(subtotal.path);
const tenBefore = snapshot(ten.path);
const baseline = manifest('01-baseline', [subtotal, ten]);
check('fresh C baseline', () => {
  assert.equal(existsSync(join(work, 'twenty-percent.wasm')), false);
  assert.equal(existsSync(join(work, 'flat-125.wasm')), false);
  total(baseline, 3240, ['subtotal', 3600], ['ten-percent', 3240]);
});

const twenty = build('twenty-percent', join(here, 'modules/twenty-percent.rs'), rustc);
const twentyBefore = snapshot(twenty.path);
const replaced = manifest('02-replaced', [subtotal, twenty]);
check('fresh Rust replacement with the same host and C builds', () => {
  total(replaced, 2880, ['subtotal', 3600], ['twenty-percent', 2880]);
  assert.deepEqual(hostFiles.map(snapshot), hostBefore);
  assert.deepEqual(snapshot(subtotal.path), subtotalBefore);
  assert.deepEqual(snapshot(ten.path), tenBefore);
  assert.equal(existsSync(join(work, 'flat-125.wasm')), false);
});

const flat = build('flat-125', join(here, 'modules/flat-125.c'));
const added = manifest('03-added', [subtotal, twenty, flat]);
check('fresh added C discount with the same host and other WASM files', () => {
  total(added, 2755, ['subtotal', 3600], ['twenty-percent', 2880], ['flat-125', 2755]);
  assert.deepEqual(hostFiles.map(snapshot), hostBefore);
  assert.deepEqual(snapshot(subtotal.path), subtotalBefore);
  assert.deepEqual(snapshot(ten.path), tenBefore);
  assert.deepEqual(snapshot(twenty.path), twentyBefore);
});

check('tool paths are explicit and builds preserve an existing output', () => {
  const cSource = join(here, 'modules/subtotal.c');
  const rustSource = join(here, 'modules/twenty-percent.rs');
  failure(cli(buildScript, 'wasi-sdk', cSource, subtotal.path), /absolute WASI SDK directory path/);
  failure(cli(buildScript, 'rustc', rustSource, twenty.path), /absolute rustc executable path/);
  failure(cli(order, 'run', 'wasmtime', baseline.file, '3', '1200', ...baseline.pins), /absolute Wasmtime executable path/);
  failure(cli(buildScript, sdk, cSource, subtotal.path), /EEXIST/);
  assert.deepEqual(snapshot(subtotal.path), subtotalBefore);
  assert.deepEqual(snapshot(twenty.path), twentyBefore);
});

check('integer limits, floor rounding and zero saturation', () => {
  assert.equal(success(run(baseline, '1000', '100000')).totalCents, 90_000_000);
  assert.equal(success(run(baseline, '3', '43')).totalCents, 117);
  assert.equal(success(run(added, '1', '0')).totalCents, 0);
  assert.equal(success(run(added, '1', '100')).totalCents, 0);
  total(manifest('subtotal-only', [subtotal]), 3600, ['subtotal', 3600]);
  for (const quantity of ['0', '01', '1001', '-1', '1.0', '1e0', '1\n']) {
    failure(run(baseline, quantity, '100'), /quantity/);
  }
  for (const unit of ['-100', '1.5', '100000001', '99999999999999999999']) {
    failure(run(baseline, '1', unit), /unit cents/);
  }
  failure(run(baseline, '2', '50000001'), /subtotal exceeds maximum/);
});

check('manifest and interface version rejection', () => {
  const format = manifest('wrong-format', [subtotal], 'BABYLON-ORDER-MANIFEST 2\ninterface 1\n');
  const protocol = manifest('wrong-interface', [subtotal], 'BABYLON-ORDER-MANIFEST 1\ninterface 2\n');
  failure(inspect(format), /Unsupported manifest version/);
  failure(run(protocol), /Unsupported manifest interface version/);
});

check('manifest order, uniqueness, size and path restrictions', () => {
  failure(inspect(manifest('duplicate', [subtotal, subtotal])), /uniquely named/);
  failure(inspect(manifest('too-many', [subtotal, ten, twenty, flat, ten])), /one to four stages/);
  const traversal = manifest('traversal', [{ ...subtotal, id: '../subtotal' }]);
  failure(inspect(traversal), /Invalid manifest stage/);
  const orderFile = join(work, 'wrong-stage-order.manifest');
  writeFileSync(orderFile, `BABYLON-ORDER-MANIFEST 1\ninterface 1\ndiscount subtotal ${subtotal.digest}\n`);
  failure(inspect({ file: orderFile, pins: [] }), /Expected one subtotal/);
  const largeManifest = join(work, 'oversized-manifest.manifest');
  writeFileSync(largeManifest, 'x'.repeat(1025));
  failure(inspect({ file: largeManifest, pins: [] }), /File exceeds size limit/);
});

check('independent pins, changed bytes and forged manifest rejection', () => {
  failure(inspect({ ...baseline, pins: [baseline.pins[0]] }), /Missing trusted SHA-256 for ten-percent/);
  failure(inspect({ ...baseline, pins: [...baseline.pins, baseline.pins[0]] }), /independently trusted/);
  const changed = readFileSync(flat.path);
  changed[changed.length - 1] ^= 1;
  writeFileSync(join(work, 'tampered.wasm'), changed);
  const original = { ...flat, id: 'tampered' };
  const tampered = manifest('tampered', [subtotal, original]);
  failure(run(tampered), /Module SHA-256 mismatch for tampered/);
  const forged = manifest('forged', [subtotal, { ...original, digest: sha256(changed) }]);
  failure(run({ ...forged, pins: tampered.pins }), /Manifest SHA-256 differs from trusted pin for tampered/);
});

check('pinned module size and core header restrictions', () => {
  for (const [id, bytes, error] of [
    ['oversized', Buffer.alloc(MODULE_BYTES + 1), /File exceeds size limit/],
    ['not-wasm', Buffer.from('bad header'), /Invalid core WASM header/],
  ]) {
    writeFileSync(join(work, id + '.wasm'), bytes);
    failure(inspect(manifest(id, [{ id, digest: sha256(bytes) }])), error);
  }
});

check('inspection is inert and all pins are checked before execution', () => {
  const trap = cFixture('trap', 'int main(void) { __builtin_trap(); }');
  const trapOnly = manifest('trap-only', [trap]);
  assert.deepEqual(success(inspect(trapOnly)).stages.map(stage => stage.id), ['trap']);
  failure(run(trapOnly), /trap: Wasmtime failed/);
  const untethered = { ...flat, digest: '0'.repeat(64) };
  failure(run(manifest('trap-and-mismatch', [trap, untethered])), /SHA-256 mismatch for flat-125/);
});

check('invalid guest replies leave stdout empty', () => {
  for (const [id, format, error] of [
    ['future', 'BABYLON-ORDER 2 discount 1', /Unsupported reply interface version/],
    ['wrong-role', 'BABYLON-ORDER 1 subtotal 1', /Unexpected reply role/],
    ['extra-line', 'BABYLON-ORDER 1 discount 1\nextra', /Invalid reply framing/],
    ['negative', 'BABYLON-ORDER 1 discount -1', /Invalid reply framing/],
    ['huge', 'BABYLON-ORDER 1 discount 100000001', /Out of bounds: huge reply amount/],
    ['increase', 'BABYLON-ORDER 1 discount 3601', /Discount increased the amount/],
    ['long-reply', 'x'.repeat(512), /WASI reply exceeds 64 bytes/],
  ]) {
    const bad = cFixture(id, `#include <stdio.h>\nint main(void) { return puts(${JSON.stringify(format)}) < 0; }`);
    failure(run(manifest(id, [subtotal, bad])), error);
  }
  const wrong = cFixture('wrong-subtotal', '#include <stdio.h>\nint main(void) { return puts("BABYLON-ORDER 1 subtotal 1") < 0; }');
  failure(run(manifest('wrong-subtotal', [wrong])), /Incorrect subtotal/);
});

check('nonzero exit and resource limits fail the whole pipeline', () => {
  const nonzero = cFixture('nonzero', 'int main(void) { return 7; }');
  failure(run(manifest('nonzero', [subtotal, nonzero])), /nonzero: Wasmtime failed \(7\)/);
  const loop = cFixture('loop', 'int main(void) { volatile unsigned n = 0; for (;;) ++n; }');
  failure(run(manifest('loop', [subtotal, loop])), /loop: Wasmtime failed/);
  const memory = cFixture('memory', 'volatile unsigned char large[17 * 1024 * 1024];\nint main(void) { return large[0]; }');
  failure(run(manifest('memory', [subtotal, memory])), /memory: Wasmtime failed/);
});

check('guest has no preopens or inherited host environment', () => {
  const probe = cFixture('capabilities', `
#include <stdio.h>
#include <stdlib.h>
#include <wasi/api.h>
int main(void) {
    __wasi_prestat_t preopen;
    if (__wasi_fd_prestat_get(3, &preopen) != __WASI_ERRNO_BADF ||
        getenv("BABYLON_ORDER_TEST_SECRET") != NULL) return 1;
    return puts("BABYLON-ORDER 1 discount 3600") < 0;
}`);
  total(manifest('capabilities', [subtotal, probe]), 3600, ['subtotal', 3600], ['capabilities', 3600]);
});

console.log(`${passed} checks passed across ${commandCount} CLI invocations`);
