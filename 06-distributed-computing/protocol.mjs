import {
  checkModuleHeader, checkTrustedDigest, MODULE_BYTES, readBounded, readUtf8, sha256,
} from './files.mjs';

export const MAX_RECORDS = 4096;
export const MAX_SHARDS = 16;
export const MAX_VALUE = 1_000_000;
export const REPLY_BYTES = 32;
const TASK_BYTES = 384 * 1024;
const RECEIPT_BYTES = 1024;
const taskKind = 'babylon.shard-task';
const receiptKind = 'babylon.shard-receipt';
const contract = 'babylon.numeric-aggregate/v1';
const resultFields = ['count', 'sum', 'sumSquares', 'min', 'max'];
const inputFields = ['shardId', 'offset', 'values'];

export const encode = value => JSON.stringify(value) + '\n';
export const digest = value => sha256(encode(value));
export const shardId = index => `shard-${String(index).padStart(2, '0')}`;
export const validShardId = value => typeof value === 'string' && value.length === 8 && /^shard-(0[0-9]|1[0-5])$/u.test(value);

function fields(value, expected) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    JSON.stringify(Object.keys(value)) === JSON.stringify(expected);
}

function canonical(path, limit, code) {
  try {
    const wire = readUtf8(path, limit);
    const value = JSON.parse(wire);
    if (encode(value) !== wire) throw new Error('expected canonical JSON');
    return { wire, value };
  } catch (error) {
    throw new Error(`${code}: ${error.message}`);
  }
}

function integer(value, max) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max;
}

export function makePlan(count, shards, module, modulePin) {
  const values = Array.from({ length: count }, (_, i) => {
    if (i === 0) return 0;
    if (i === count - 1) return MAX_VALUE;
    return ((Math.imul(i, 1_664_525) + 1_013_904_223) >>> 0) % (MAX_VALUE + 1);
  });
  const base64 = module.toString('base64');
  const jobs = Array.from({ length: shards }, (_, i) => {
    const offset = Math.floor(i * count / shards);
    const end = Math.floor((i + 1) * count / shards);
    const input = { shardId: shardId(i), offset, values: values.slice(offset, end) };
    const inputSha256 = digest(input);
    const task = { kind: taskKind, version: 1, contract, input, inputSha256, module: base64, moduleSha256: modulePin };
    const wire = encode(task);
    if (Buffer.byteLength(wire) > TASK_BYTES) throw new Error('TASK_SIZE: envelope exceeds limit');
    return { input, inputSha256, taskSha256: sha256(wire), wire };
  });
  return { jobs, datasetSha256: digest(values), count, modulePin };
}

export function loadPinnedModule(path, pin) {
  checkTrustedDigest(pin);
  const module = readBounded(path, MODULE_BYTES);
  if (sha256(module) !== pin) throw new Error('MODULE_PIN: local module differs from trusted digest');
  checkModuleHeader(module);
  return module;
}

export function readTask(path, expected) {
  const { wire, value: task } = canonical(path, TASK_BYTES, 'TASK_FORMAT');
  if (!fields(task, ['kind', 'version', 'contract', 'input', 'inputSha256', 'module', 'moduleSha256']) ||
      task.kind !== taskKind || task.version !== 1 || task.contract !== contract ||
      !fields(task.input, inputFields)) throw new Error('TASK_FORMAT: unexpected fields or contract');
  const { input, inputSha256, moduleSha256 } = task;
  if (!validShardId(input.shardId) || !integer(input.offset, MAX_RECORDS) || !Array.isArray(input.values) ||
      input.values.length > MAX_RECORDS - input.offset || input.values.some(value => !integer(value, MAX_VALUE))) {
    throw new Error('TASK_INPUT: invalid shard ID, range or record value');
  }
  if (digest(input) !== inputSha256) throw new Error('INPUT_INTEGRITY: input digest mismatch');
  if (typeof task.module !== 'string' || task.module.length > 4 * Math.ceil(MODULE_BYTES / 3)) {
    throw new Error('MODULE_FORMAT: bad base64 size or type');
  }
  const module = Buffer.from(task.module, 'base64');
  if (module.length > MODULE_BYTES || module.toString('base64') !== task.module) {
    throw new Error('MODULE_FORMAT: bad base64 encoding or decoded size');
  }
  if (sha256(module) !== moduleSha256) throw new Error('MODULE_INTEGRITY: embedded module digest mismatch');
  if (moduleSha256 !== expected.modulePin) throw new Error('MODULE_PIN: embedded module differs from trusted digest');
  checkModuleHeader(module);
  if (input.shardId !== expected.id || inputSha256 !== expected.inputSha256) {
    throw new Error('INPUT_IDENTITY: shard or input differs from coordinator assignment');
  }
  if (sha256(wire) !== expected.taskSha256) throw new Error('TASK_IDENTITY: envelope differs from coordinator assignment');
  return { module, input, inputSha256, taskSha256: expected.taskSha256, moduleSha256 };
}

export function guestRequest(values) {
  const wire = Buffer.alloc(8 + 4 * values.length);
  wire.write('BDA1');
  wire.writeUInt32LE(values.length, 4);
  values.forEach((value, i) => wire.writeUInt32LE(value, 8 + 4 * i));
  return wire;
}

function validResult(result) {
  if (!fields(result, resultFields) || !integer(result.count, MAX_RECORDS) ||
      !integer(result.sum, result.count * MAX_VALUE) ||
      !integer(result.sumSquares, result.count * MAX_VALUE ** 2)) return false;
  if (result.count === 0) return result.min === null && result.max === null;
  return integer(result.min, MAX_VALUE) && integer(result.max, MAX_VALUE) && result.min <= result.max;
}

export function guestResult(reply, expectedCount) {
  if (reply.length !== REPLY_BYTES || !reply.subarray(0, 4).equals(Buffer.from('BDR1'))) {
    throw new Error('GUEST_REPLY: bad size or magic');
  }
  const count = reply.readUInt32LE(4);
  const min = reply.readUInt32LE(24);
  const max = reply.readUInt32LE(28);
  const result = {
    count, sum: Number(reply.readBigUInt64LE(8)), sumSquares: Number(reply.readBigUInt64LE(16)),
    min: count ? min : null, max: count ? max : null,
  };
  if (count !== expectedCount || (!count && (min !== 0 || max !== 0)) || !validResult(result)) {
    throw new Error('GUEST_REPLY: result outside the contract bounds');
  }
  return result;
}

export function makeReceipt(task, result) {
  const claim = {
    kind: receiptKind, version: 1, contract, shardId: task.input.shardId,
    inputSha256: task.inputSha256, taskSha256: task.taskSha256, moduleSha256: task.moduleSha256, result,
  };
  return { ...claim, receiptSha256: digest(claim) };
}

export function readReceipt(path) {
  const { wire, value } = canonical(path, RECEIPT_BYTES, 'RECEIPT_FORMAT');
  if (!fields(value, ['kind', 'version', 'contract', 'shardId', 'inputSha256', 'taskSha256', 'moduleSha256',
    'result', 'receiptSha256']) || value.kind !== receiptKind || value.version !== 1 || value.contract !== contract ||
    !validShardId(value.shardId) || !validResult(value.result)) throw new Error('RECEIPT_FORMAT: bad fields or values');
  const { receiptSha256, ...claim } = value;
  if (digest(claim) !== receiptSha256) throw new Error(`RECEIPT_INTEGRITY: ${claim.shardId}`);
  return { claim, wire };
}

// The coordinator verifies with integer arithmetic independent of the C guest.
function reference(values) {
  const sum = values.reduce((total, value) => total + BigInt(value), 0n);
  const sumSquares = values.reduce((total, value) => total + BigInt(value) ** 2n, 0n);
  return {
    count: values.length, sum: Number(sum), sumSquares: Number(sumSquares),
    min: values.length ? Math.min(...values) : null, max: values.length ? Math.max(...values) : null,
  };
}

export function verifyReceipt(claim, job, modulePin) {
  if (claim.moduleSha256 !== modulePin || claim.inputSha256 !== job.inputSha256 || claim.taskSha256 !== job.taskSha256) {
    throw new Error(`RECEIPT_IDENTITY: ${claim.shardId} differs from coordinator assignment`);
  }
  if (encode(claim.result) !== encode(reference(job.input.values))) {
    throw new Error(`WRONG_RESULT: ${claim.shardId} differs from the integer oracle`);
  }
}

export function aggregate(plan, accepted) {
  const missing = plan.jobs.filter(job => !accepted.has(job.input.shardId));
  if (missing.length) throw new Error(`MISSING_RECEIPT: ${missing.map(job => job.input.shardId).join(', ')}`);
  const result = { count: 0, sum: 0, sumSquares: 0, min: null, max: null };
  for (const { input } of plan.jobs) {
    if (input.offset !== result.count) throw new Error('COVERAGE: shard offset does not match covered prefix');
    const shard = accepted.get(input.shardId);
    result.count += shard.count;
    result.sum += shard.sum;
    result.sumSquares += shard.sumSquares;
    if (shard.count !== 0) {
      result.min = result.min === null ? shard.min : Math.min(result.min, shard.min);
      result.max = result.max === null ? shard.max : Math.max(result.max, shard.max);
    }
  }
  if (result.count !== plan.count || !validResult(result)) throw new Error('COVERAGE: invalid complete aggregate');
  return { kind: 'babylon.numeric-aggregate', version: 1, contract, datasetSha256: plan.datasetSha256,
    moduleSha256: plan.modulePin, result };
}
