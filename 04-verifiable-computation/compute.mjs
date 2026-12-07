import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MODULE_BYTES, checkModuleHeader, readBounded, readUtf8, sha256, writeNew,
} from './files.mjs';

const KIND = 'babylon.computation-receipt';
const VERSION = 1;
const CONTRACT = 'babylon.invoice-reconciliation/v1';
const RUNNER = 'wasmtime-cli';
const PROFILE = 'babylon.wasi-preview1-bounded/v1';
const MAX_LINES = 8;
const MAX_QUANTITY = 1000;
const MAX_UNIT_CENTS = 100_000;
const MAX_CENTS = MAX_LINES * MAX_QUANTITY * MAX_UNIT_CENTS;
const INPUT_BYTES = 1024;
const RECEIPT_BYTES = 384 * 1024;

class Failure extends Error {
  constructor(code, message, exitStatus = 1) {
    super(`${code}: ${message}`);
    this.exitStatus = exitStatus;
  }
}

function check(code, action) {
  try {
    return action();
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure(code, error.message);
  }
}

function isDigest(value) {
  return typeof value === 'string' && value.length === 64 && !/[^0-9a-f]/u.test(value);
}

function exactFields(value, fields) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== fields.length || !fields.every(field => Object.hasOwn(value, field))) {
    throw new Error('Unexpected JSON fields');
  }
}

function integer(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Expected ${label} to be an integer from ${min} to ${max}`);
  }
  return value;
}

function inputShape(input) {
  exactFields(input, ['lines', 'paidCents']);
  if (!Array.isArray(input.lines) || input.lines.length < 1 || input.lines.length > MAX_LINES) {
    throw new Error(`Expected one to ${MAX_LINES} invoice lines`);
  }
  const lines = input.lines.map(line => {
    exactFields(line, ['quantity', 'unitCents']);
    return {
      quantity: integer(line.quantity, 1, MAX_QUANTITY, 'quantity'),
      unitCents: integer(line.unitCents, 0, MAX_UNIT_CENTS, 'unitCents'),
    };
  });
  return { lines, paidCents: integer(input.paidCents, 0, MAX_CENTS, 'paidCents') };
}

function resultShape(result) {
  exactFields(result, ['subtotalCents', 'paidCents', 'outstandingCents']);
  return {
    subtotalCents: integer(result.subtotalCents, 0, MAX_CENTS, 'subtotalCents'),
    paidCents: integer(result.paidCents, 0, MAX_CENTS, 'paidCents'),
    outstandingCents: integer(result.outstandingCents, -MAX_CENTS, MAX_CENTS, 'outstandingCents'),
  };
}

function executionShape(execution) {
  exactFields(execution, ['runner', 'profile', 'platform', 'arch']);
  const { runner, profile, platform, arch } = execution;
  if (runner !== RUNNER || profile !== PROFILE || !['win32', 'linux', 'darwin'].includes(platform) ||
      !['x64', 'arm64'].includes(arch)) throw new Error('Invalid producer-reported execution metadata');
  return { runner, profile, platform, arch };
}

function canonical(value) {
  return JSON.stringify(value) + '\n';
}

function parseCanonical(text, shape) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('Invalid JSON');
  }
  const value = shape(json);
  if (text !== canonical(value)) throw new Error('Expected canonical JSON');
  return value;
}

function receiptShape(receipt) {
  exactFields(receipt, [
    'kind', 'version', 'contract', 'input', 'inputSha256', 'module', 'moduleSha256',
    'result', 'producerReportedExecution',
  ]);
  const { kind, version, contract, inputSha256, module, moduleSha256 } = receipt;
  if (kind !== KIND || version !== VERSION || contract !== CONTRACT) throw new Error('Unsupported receipt or contract version');
  if (typeof module !== 'string' || !isDigest(moduleSha256) || !isDigest(inputSha256)) {
    throw new Error('Invalid module field or embedded SHA-256');
  }
  return {
    kind, version, contract, input: inputShape(receipt.input), inputSha256, module, moduleSha256,
    result: resultShape(receipt.result),
    producerReportedExecution: executionShape(receipt.producerReportedExecution),
  };
}

function moduleFromReceipt(receipt) {
  const encoded = receipt.module;
  if (!encoded || encoded.length > 4 * Math.ceil(MODULE_BYTES / 3)) throw new Error('Invalid module size');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > MODULE_BYTES || bytes.toString('base64') !== encoded) {
    throw new Error('Invalid module encoding or size');
  }
  return bytes;
}

function checkModule(bytes, trusted, embedded) {
  const actual = sha256(bytes);
  if (embedded !== undefined && actual !== embedded) {
    throw new Failure('MODULE_INTEGRITY', 'WASM bytes differ from the declared SHA-256');
  }
  if (actual !== trusted) throw new Failure('MODULE_PIN', 'WASM SHA-256 differs from the trusted module pin', 3);
  check('MODULE', () => checkModuleHeader(bytes));
}

function inputWire({ lines, paidCents }) {
  const bytes = Buffer.alloc(12 + 8 * lines.length);
  bytes.write('BRC1');
  bytes.writeUInt32LE(lines.length, 4);
  bytes.writeUInt32LE(paidCents, 8);
  for (const [index, { quantity, unitCents }] of lines.entries()) {
    bytes.writeUInt32LE(quantity, 12 + 8 * index);
    bytes.writeUInt32LE(unitCents, 16 + 8 * index);
  }
  return bytes;
}

async function execute(wasmtime, module, input) {
  const { replay } = await import('./runtime.mjs');
  const text = check('RUNTIME', () => replay(wasmtime, module, inputWire(input)));
  return check('OUTPUT', () => parseCanonical(text, resultShape));
}

function writeReceipt(path, receipt) {
  const bytes = Buffer.from(canonical(receipt));
  if (bytes.length > RECEIPT_BYTES) throw new Error('Receipt exceeds size limit');
  writeNew(path, bytes);
}

async function produce(wasmtime, modulePath, trusted, inputPath, out) {
  const input = check('INPUT', () => parseCanonical(readUtf8(inputPath, INPUT_BYTES), inputShape));
  const module = check('MODULE', () => readBounded(modulePath, MODULE_BYTES));
  checkModule(module, trusted);
  const inputSha256 = sha256(canonical(input));
  const result = await execute(wasmtime, module, input);
  const producerReportedExecution = executionShape({
    runner: RUNNER, profile: PROFILE, platform: process.platform, arch: process.arch,
  });
  check('WRITE', () => writeReceipt(out, {
    kind: KIND, version: VERSION, contract: CONTRACT, input, inputSha256,
    module: module.toString('base64'), moduleSha256: trusted, result, producerReportedExecution,
  }));
  return { status: 'produced', moduleSha256: trusted, inputSha256, result };
}

async function verify(command, wasmtime, path, trusted, expectedInput) {
  const receipt = check('RECEIPT', () => parseCanonical(readUtf8(path, RECEIPT_BYTES), receiptShape));
  const module = check('MODULE', () => moduleFromReceipt(receipt));
  checkModule(module, trusted, receipt.moduleSha256);
  const inputSha256 = sha256(canonical(receipt.input));
  if (receipt.inputSha256 !== inputSha256) {
    throw new Failure('INPUT_INTEGRITY', 'Receipt input differs from the declared SHA-256');
  }
  if (expectedInput !== undefined && inputSha256 !== expectedInput) {
    throw new Failure('INPUT_PIN', 'Receipt input SHA-256 differs from the independently expected input pin', 3);
  }
  const status = {
    contract: CONTRACT, moduleSha256: trusted, inputSha256, inputPinChecked: expectedInput !== undefined,
  };
  if (command === 'inspect') {
    return { status: 'inspected', ...status, moduleBytes: module.length, claimedResult: receipt.result,
      producerReportedExecution: receipt.producerReportedExecution };
  }
  const result = await execute(wasmtime, module, receipt.input);
  if (canonical(result) !== canonical(receipt.result)) {
    throw new Failure('RESULT_MISMATCH', `claimed ${JSON.stringify(receipt.result)}, replayed ${JSON.stringify(result)}`, 2);
  }
  return { status: 'match', ...status, result };
}

function pins(trusted, expectedInput) {
  if (!isDigest(trusted)) throw new Failure('USAGE', 'Supply an independently trusted lowercase module SHA-256');
  if (expectedInput !== undefined && !isDigest(expectedInput)) {
    throw new Failure('USAGE', 'Expected input pin must be a lowercase SHA-256');
  }
}

try {
  const [command, ...args] = process.argv.slice(2);
  let result;
  if (command === 'build' && args.length === 2) {
    const [sdk, out] = args;
    const { buildWasi } = await import('./build.mjs');
    const source = fileURLToPath(new URL('reconcile.c', import.meta.url));
    result = check('BUILD', () => buildWasi(sdk, source, resolve(out)));
  } else if (command === 'produce' && args.length === 5) {
    const [wasmtime, module, trusted, input, out] = args;
    pins(trusted);
    result = await produce(wasmtime, module, trusted, input, out);
  } else if (command === 'verify' && (args.length === 3 || args.length === 4)) {
    const [wasmtime, receipt, trusted, expectedInput] = args;
    pins(trusted, expectedInput);
    result = await verify(command, wasmtime, receipt, trusted, expectedInput);
  } else if (command === 'inspect' && (args.length === 2 || args.length === 3)) {
    const [receipt, trusted, expectedInput] = args;
    pins(trusted, expectedInput);
    result = await verify(command, undefined, receipt, trusted, expectedInput);
  } else {
    throw new Failure('USAGE', [
      'compute.mjs build <absolute-wasi-sdk-dir> <out.wasm>',
      'compute.mjs produce <absolute-wasmtime-executable> <module.wasm> <trusted-module-sha256> <input.json> <out.json>',
      'compute.mjs verify <absolute-wasmtime-executable> <receipt.json> <trusted-module-sha256> [expected-input-sha256]',
      'compute.mjs inspect <receipt.json> <trusted-module-sha256> [expected-input-sha256]',
    ].join('\n'));
  }
  process.stdout.write(canonical(result));
} catch (error) {
  console.error(error instanceof Failure ? error.message : `${process.argv[2] === 'build' ? 'BUILD' : 'ERROR'}: ${error.message}`);
  process.exitCode = error.exitStatus ?? 1;
}
