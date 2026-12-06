import { spawnSync } from 'node:child_process';
import { closeSync, fstatSync, mkdtempSync, openSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  checkModuleHeader, executablePath, MODULE_BYTES, readBounded, readUtf8, sha256,
} from './files.mjs';

const MANIFEST_BYTES = 1024;
const MAX_QUANTITY = 1000;
const MAX_CENTS = 100_000_000;
const MAX_REPLY_BYTES = 64;
const idPattern = '[a-z][a-z0-9-]{0,31}';
const digestPattern = '[0-9a-f]{64}';
const stagePattern = new RegExp(`^(subtotal|discount) (${idPattern}) (${digestPattern})$`, 'u');
const pinPattern = new RegExp(`^(${idPattern})=(${digestPattern})$`, 'u');

function integer(text, min, max, label) {
  if (!text || /[^0-9]/u.test(text) || text.length > String(max).length ||
      (text.length > 1 && text.startsWith('0'))) throw new Error(`Invalid ${label}`);
  const value = Number(text);
  if (value < min || value > max) throw new Error(`Out of bounds: ${label}`);
  return value;
}

function loadManifest(path, suppliedPins) {
  const lines = readUtf8(path, MANIFEST_BYTES).replaceAll('\r\n', '\n').split('\n');
  if (lines.pop() !== '' || lines.some(line => /[^\x20-\x7e]/u.test(line))) {
    throw new Error('Invalid manifest framing');
  }
  const [format, protocol, ...records] = lines;
  if (format !== 'BABYLON-ORDER-MANIFEST 1') throw new Error('Unsupported manifest version');
  if (protocol !== 'interface 1') throw new Error('Unsupported manifest interface version');
  if (records.length < 1 || records.length > 4) throw new Error('Expected one to four stages');

  const ids = new Set();
  const stages = records.map((record, index) => {
    const match = stagePattern.exec(record);
    if (!match) throw new Error('Invalid manifest stage');
    const [, role, id, digest] = match;
    if (role !== (index === 0 ? 'subtotal' : 'discount') || ids.has(id)) {
      throw new Error('Expected one subtotal followed by uniquely named discounts');
    }
    ids.add(id);
    return { role, id, sha256: digest };
  });

  const pins = new Map();
  for (const pin of suppliedPins) {
    const match = pinPattern.exec(pin);
    if (!match || match[0] !== pin || !ids.has(match[1]) || pins.has(match[1])) {
      throw new Error('Expected one independently trusted id=sha256 per stage');
    }
    pins.set(match[1], match[2]);
  }
  return stages.map(stage => {
    const trusted = pins.get(stage.id);
    if (!trusted) throw new Error(`Missing trusted SHA-256 for ${stage.id}`);
    if (trusted !== stage.sha256) throw new Error(`Manifest SHA-256 differs from trusted pin for ${stage.id}`);
    const bytes = readBounded(join(dirname(path), stage.id + '.wasm'), MODULE_BYTES);
    if (sha256(bytes) !== trusted) throw new Error(`Module SHA-256 mismatch for ${stage.id}`);
    checkModuleHeader(bytes);
    return { ...stage, bytes };
  });
}

function invoke(runtime, scratch, stage, input) {
  const path = join(scratch, stage.id + '.wasm');
  const stdin = join(scratch, 'stdin');
  const stdout = join(scratch, 'stdout');
  // Execute the verified byte snapshot, even if the manifest directory changes.
  let inputFd;
  let outputFd;
  try {
    writeFileSync(path, stage.bytes, { flag: 'wx', mode: 0o600 });
    writeFileSync(stdin, input, { flag: 'wx', mode: 0o600 });
    inputFd = openSync(stdin, 'r');
    outputFd = openSync(stdout, 'wx', 0o600);
    const result = spawnSync(runtime, [
      'run', '-C', 'cache=n',
      '-W', 'fuel=1000000,max-memory-size=16777216,max-memories=1,max-instances=1,max-tables=1,max-table-elements=10000,timeout=1s',
      '-S', 'inherit-network=n,allow-ip-name-lookup=n,tcp=n,udp=n,http=n,threads=n,inherit-env=n,inherit-stderr=n,hostcall-fuel=1048576',
      path,
    ], {
      cwd: scratch, env: {}, shell: false, windowsHide: true,
      stdio: [inputFd, outputFd, 'ignore'], timeout: 5000, killSignal: 'SIGKILL',
    });
    if (fstatSync(outputFd).size > MAX_REPLY_BYTES) {
      throw new Error(`${stage.id}: WASI reply exceeds ${MAX_REPLY_BYTES} bytes`);
    }
    if (result.error?.code === 'ETIMEDOUT') throw new Error(`${stage.id}: Wasmtime subprocess timed out`);
    if (result.error || result.status !== 0) {
      throw new Error(`${stage.id}: Wasmtime failed (${result.error?.code ?? result.signal ?? result.status})`);
    }
    return readBounded(stdout, MAX_REPLY_BYTES).toString('latin1');
  } finally {
    if (inputFd !== undefined) closeSync(inputFd);
    if (outputFd !== undefined) closeSync(outputFd);
    for (const file of [stdin, stdout, path]) rmSync(file, { force: true });
  }
}

function amountFromReply(reply, stage) {
  const frame = /^BABYLON-ORDER ([0-9]+) (subtotal|discount) ([0-9]+)\n$/u.exec(reply);
  if (!frame || frame[0] !== reply) throw new Error(`${stage.id}: Invalid reply framing`);
  if (frame[1] !== '1') throw new Error(`${stage.id}: Unsupported reply interface version`);
  if (frame[2] !== stage.role) throw new Error(`${stage.id}: Unexpected reply role`);
  return integer(frame[3], 0, MAX_CENTS, `${stage.id} reply amount`);
}

function run(wasmtime, manifest, quantityText, unitText, pins) {
  const quantity = integer(quantityText, 1, MAX_QUANTITY, 'quantity');
  const unitCents = integer(unitText, 0, MAX_CENTS, 'unit cents');
  const expectedSubtotal = quantity * unitCents;
  if (expectedSubtotal > MAX_CENTS) throw new Error('Order subtotal exceeds maximum');
  const stages = loadManifest(manifest, pins);
  const runtime = executablePath(wasmtime, 'Wasmtime executable');
  const scratch = mkdtempSync(join(tmpdir(), 'babylon-order-'));
  try {
    let cents = expectedSubtotal;
    const results = stages.map(stage => {
      const args = stage.role === 'subtotal' ? `${quantity} ${unitCents}` : cents;
      const reply = invoke(runtime, scratch, stage, `BABYLON-ORDER 1 ${stage.role} ${args}\n`);
      const next = amountFromReply(reply, stage);
      if (stage.role === 'subtotal' && next !== expectedSubtotal) {
        throw new Error(`${stage.id}: Incorrect subtotal`);
      }
      if (stage.role === 'discount' && next > cents) {
        throw new Error(`${stage.id}: Discount increased the amount`);
      }
      cents = next;
      return { id: stage.id, cents };
    });
    return { totalCents: cents, stages: results };
  } finally {
    rmdirSync(scratch);
  }
}

try {
  const [command, ...args] = process.argv.slice(2);
  let result;
  if (command === 'inspect' && args.length >= 1) {
    const [manifest, ...pins] = args;
    result = {
      manifestVersion: 1, interfaceVersion: 1,
      stages: loadManifest(resolve(manifest), pins).map(({ id, role, sha256, bytes }) => ({
        id, role, sha256, size: bytes.length,
      })),
    };
  } else if (command === 'run' && args.length >= 4) {
    const [wasmtime, manifest, quantity, unitCents, ...pins] = args;
    result = run(wasmtime, resolve(manifest), quantity, unitCents, pins);
  } else {
    throw new Error('Usage: order.mjs inspect <manifest> <id=sha256>... | run <absolute-wasmtime> <manifest> <quantity> <unit-cents> <id=sha256>...');
  }
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
