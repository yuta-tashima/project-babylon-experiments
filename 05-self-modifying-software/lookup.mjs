import { randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, rmdirSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWasi } from './build.mjs';
import { checkModuleHeader, executablePath, MODULE_BYTES, readBounded, readUtf8, sha256 } from './files.mjs';
import { execute } from './runtime.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const sandbox = join(here, '.sandbox');
const baseline = 'linear-v1';
const candidate = 'binary-v1';
const workloadId = 'late-lookups-v1';
const metric = 'fewer-comparisons';
const workload = {
  values: Array.from({ length: 64 }, (_, i) => 2 * i - 64),
  targets: [62, 60, 58, 56, 64, 61, 0, -64, -65],
};
const fixtures = [
  { values: [], targets: [0, -2147483648, 2147483647] },
  { values: [0], targets: [0, -1, 1] },
  { values: [-2147483648, -2, 0, 7, 2147483647], targets: [-2147483648, 2147483647, -1, 0, 7, 7] },
  { values: [-10, -5, 3, 8, 11, 19], targets: [-10, -5, 3, 8, 11, 19, -11, 2, 12, 20] },
  { values: [4, 8], targets: Array.from({ length: 16 }, (_, i) => i) },
];

const encode = value => JSON.stringify(value) + '\n';

function workspace(path) {
  const work = resolve(path);
  const name = basename(work);
  if (dirname(work) !== sandbox || /^self-modifying-[a-zA-Z0-9-]+$/u.exec(name)?.[0] !== name ||
      !lstatSync(sandbox).isDirectory() || !lstatSync(work).isDirectory()) {
    throw new Error('WORKSPACE: use an existing, non-linked experiment .sandbox/self-modifying-* directory');
  }
  return work;
}

function trustedModules(linear, binary) {
  for (const pin of [linear, binary]) {
    if (pin.length !== 64 || /[^0-9a-f]/u.test(pin)) {
      throw new Error('MODULE_PIN: expected two lowercase SHA-256 digests');
    }
  }
  if (linear === binary) throw new Error('MODULE_PIN: module versions must have distinct digests');
  return { [baseline]: { id: baseline, sha256: linear }, [candidate]: { id: candidate, sha256: binary } };
}

function loadModule(work, module) {
  const bytes = readBounded(join(work, module.id + '.wasm'), MODULE_BYTES);
  if (sha256(bytes) !== module.sha256) throw new Error(`MODULE_PIN: ${module.id} differs from its trusted digest`);
  checkModuleHeader(bytes);
  return bytes;
}

function checkpoint(pins, revision) {
  const usingCandidate = revision === 1;
  return {
    kind: 'babylon.active-lookup', version: 1, revision,
    active: pins[usingCandidate ? candidate : baseline],
    previous: revision === 0 ? null : pins[usingCandidate ? baseline : candidate],
  };
}

function activePath(work) {
  return join(work, 'active.json');
}

function readCheckpoint(work, pins) {
  const wire = readUtf8(activePath(work), 512);
  for (const revision of [0, 1, 2]) {
    const expected = checkpoint(pins, revision);
    if (wire === encode(expected)) return expected;
  }
  throw new Error('CHECKPOINT: invalid canonical checkpoint or module pin');
}

function withChangeLock(work, change) {
  const lock = join(work, '.change-lock');
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('LOCKED: another change holds the workspace lock');
    throw error;
  }
  try {
    return change();
  } finally {
    rmdirSync(lock);
  }
}

function publish(work, next) {
  const staged = join(work, `.active-${randomUUID()}.tmp`);
  // The staged bytes are complete and flushed before publishing a directory entry.
  const fd = openSync(staged, 'wx', 0o600);
  let renamed = false;
  try {
    try {
      writeFileSync(fd, encode(next));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (next.revision === 0) {
      linkSync(staged, activePath(work));
    } else {
      renameSync(staged, activePath(work));
      renamed = true;
    }
  } finally {
    if (!renamed) rmSync(staged, { force: true });
  }
}

function request({ values, targets }, solicit) {
  const wire = Buffer.alloc(16 + 4 * (values.length + targets.length));
  wire.write('BLK1');
  wire.writeUInt32LE(Number(solicit), 4);
  wire.writeUInt32LE(values.length, 8);
  wire.writeUInt32LE(targets.length, 12);
  [...values, ...targets].forEach((value, i) => wire.writeInt32LE(value, 16 + i * 4));
  return wire;
}

function parseReply(wire, { values, targets }, mayPropose) {
  const lines = wire.split('\n');
  if (lines.pop() !== '' || lines.length < 1 || lines.length > 2) {
    throw new Error('REPLY: invalid canonical lookup framing');
  }
  const [result, change] = lines;
  const header = /^BABYLON-LOOKUP 1 (0|[1-9][0-9]{0,3})((?: (?:-1|0|[1-9][0-9]?))+)$/u.exec(result);
  if (header?.[0] !== result) throw new Error('REPLY: invalid canonical lookup reply');
  const comparisons = Number(header[1]);
  const results = header[2].slice(1).split(' ').map(Number);
  if (results.length !== targets.length || results.some(index => index >= values.length) ||
      comparisons < (values.length === 0 ? 0 : targets.length) || comparisons > values.length * targets.length) {
    throw new Error('REPLY: results or comparison count outside request bounds');
  }
  let proposal = null;
  if (change !== undefined) {
    const match = /^BABYLON-CHANGE 1 ([a-z0-9-]+) ([a-z0-9-]+) ([a-z0-9-]+) ([a-z0-9-]+) (0|[1-9][0-9]{0,3})$/u.exec(change);
    if (!mayPropose || match?.[0] !== change) throw new Error('PROPOSAL: invalid canonical change proposal');
    const [, from, to, workload, objective, measured] = match;
    if (from !== baseline || to !== candidate || workload !== workloadId || objective !== metric ||
        Number(measured) !== comparisons || comparisons < 128) {
      throw new Error('PROPOSAL: unapproved transition, workload, metric or count');
    }
    proposal = { version: 1, from, to, workload, objective, observedComparisons: Number(measured) };
  }
  return { results, comparisons, proposal };
}

function evaluate(runtime, work, module, bytes, input, solicit = false) {
  const reply = parseReply(execute(runtime, work, bytes, request(input, solicit)), input,
    solicit && module.id === baseline);
  const expected = input.targets.map(target => input.values.indexOf(target));
  if (expected.some((index, i) => index !== reply.results[i])) {
    throw new Error(`ORACLE: ${module.id} returned a wrong lookup result`);
  }
  if (module.id === baseline) {
    const linearCount = expected.reduce((sum, index) => sum + (index < 0 ? input.values.length : index + 1), 0);
    if (reply.comparisons !== linearCount) throw new Error('METRIC: linear comparison count disagrees with oracle');
  }
  return reply;
}

function adapt(runtime, work, pins) {
  const current = readCheckpoint(work, pins);
  if (current.revision !== 0) throw new Error('TRANSITION: adaptation requires the initial checkpoint');
  const activeBytes = loadModule(work, current.active);
  const observation = evaluate(runtime, work, current.active, activeBytes, workload, true);
  if (!observation.proposal) throw new Error('NO_PROPOSAL: active guest did not propose a change');
  const proposed = pins[observation.proposal.to];
  const proposedBytes = loadModule(work, proposed);
  for (const input of fixtures) {
    evaluate(runtime, work, current.active, activeBytes, input);
    evaluate(runtime, work, proposed, proposedBytes, input);
  }
  const original = evaluate(runtime, work, current.active, activeBytes, workload);
  const replacement = evaluate(runtime, work, proposed, proposedBytes, workload);
  if (original.comparisons !== observation.proposal.observedComparisons) {
    throw new Error('METRIC: proposal count disagrees with workload replay');
  }
  if (replacement.comparisons >= original.comparisons) {
    throw new Error(`NO_IMPROVEMENT: ${original.comparisons} -> ${replacement.comparisons} comparisons`);
  }
  const next = checkpoint(pins, 1);
  publish(work, next);
  return { status: 'applied', checkpoint: next, proposal: observation.proposal, fixtures: fixtures.length,
    baselineComparisons: original.comparisons, candidateComparisons: replacement.comparisons };
}

function main(args) {
  const [command, ...rest] = args;
  if (command === 'build' && rest.length === 3) {
    const [sdk, path, id] = rest;
    const work = workspace(path);
    if (id !== baseline && id !== candidate) throw new Error('BUILD: expected linear-v1 or binary-v1');
    const output = join(work, id + '.wasm');
    const source = join(here, id === baseline ? 'linear.c' : 'binary.c');
    return buildWasi(sdk, source, output);
  }

  if (['init', 'inspect', 'rollback'].includes(command) && rest.length === 3) {
    const [path, linear, binary] = rest;
    const work = workspace(path);
    const pins = trustedModules(linear, binary);
    if (command === 'inspect') {
      const current = readCheckpoint(work, pins);
      loadModule(work, current.active);
      return { status: 'inspected', checkpoint: current };
    }
    return withChangeLock(work, () => {
      if (command === 'init') {
        loadModule(work, pins[baseline]);
        loadModule(work, pins[candidate]);
        const initial = checkpoint(pins, 0);
        publish(work, initial);
        return { status: 'initialized', checkpoint: initial };
      }
      const current = readCheckpoint(work, pins);
      if (current.revision !== 1) throw new Error('TRANSITION: rollback requires an applied checkpoint');
      loadModule(work, current.previous);
      const restored = checkpoint(pins, 2);
      publish(work, restored);
      return { status: 'rolled-back', checkpoint: restored };
    });
  }

  if (['run', 'adapt'].includes(command) && rest.length === 4) {
    const [wasmtime, path, linear, binary] = rest;
    const work = workspace(path);
    const pins = trustedModules(linear, binary);
    const runtime = executablePath(wasmtime, 'Wasmtime executable');
    if (command === 'adapt') return withChangeLock(work, () => adapt(runtime, work, pins));
    const current = readCheckpoint(work, pins);
    const bytes = loadModule(work, current.active);
    const result = evaluate(runtime, work, current.active, bytes, workload, true);
    return { status: 'ran', revision: current.revision, module: current.active, workload: workloadId, ...result };
  }

  throw new Error('Usage: lookup.mjs build <absolute-wasi-sdk-dir> <workspace> <linear-v1|binary-v1>\n' +
    '       lookup.mjs <init|inspect|rollback> <workspace> <linear-sha256> <binary-sha256>\n' +
    '       lookup.mjs <run|adapt> <absolute-wasmtime-executable> <workspace> <linear-sha256> <binary-sha256>');
}

try {
  console.log(JSON.stringify(main(process.argv.slice(2))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
