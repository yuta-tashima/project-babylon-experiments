import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, writeFileSync } from 'node:fs';

export const MODULE_BYTES = 256 * 1024;
export const ARTIFACT_BYTES = 384 * 1024;
export const TEXT_BYTES = 1024;
export const KNOWLEDGE_BYTES = 256;
export const SUMMARY_BYTES = 512;

const kind = 'babylon.mobile-text-agent';
const version = 1;
const labels = new Set(['schedule', 'supplies', 'other']);
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const wasmHeader = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readBounded(path, limit) {
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular file');
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error('File exceeds size limit or is not regular');
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > limit) throw new Error('File exceeds size limit');
    return buffer.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

export function readUtf8(path, limit) {
  return decoder.decode(readBounded(path, limit));
}

export function exactFields(value, fields) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== fields.length ||
      fields.some(field => !Object.hasOwn(value, field))) throw new Error('Unexpected JSON fields');
}

export function checkText(value, maxBytes, field) {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value) ||
      Buffer.byteLength(value) > maxBytes || Buffer.from(value).toString('utf8') !== value) {
    throw new Error(`Invalid ${field}`);
  }
}

export function checkLabel(label) {
  if (!labels.has(label)) throw new Error('Invalid label');
}

function checkTask(task) {
  exactFields(task, ['text', 'knowledge']);
  checkText(task.text, TEXT_BYTES, 'text');
  checkText(task.knowledge, KNOWLEDGE_BYTES, 'knowledge');
}

function checkModuleHeader(module) {
  if (!module.subarray(0, wasmHeader.length).equals(wasmHeader)) throw new Error('Invalid core WASM header');
}

function checkState(state) {
  exactFields(state, ['stage', 'label', 'summary']);
  switch (state.stage) {
    case 'classify':
      if (state.label !== null || state.summary !== null) throw new Error('Invalid classify state');
      break;
    case 'summarize':
      checkLabel(state.label);
      if (state.summary !== null) throw new Error('Invalid summarize state');
      break;
    case 'done':
      checkLabel(state.label);
      checkText(state.summary, SUMMARY_BYTES, 'summary');
      break;
    default:
      throw new Error('Invalid stage');
  }
}

export function pack(modulePath, taskPath, out) {
  const task = JSON.parse(readUtf8(taskPath, 8192));
  checkTask(task);
  const module = readBounded(modulePath, MODULE_BYTES);
  checkModuleHeader(module);
  writeArtifact(out, {
    kind, version, module: module.toString('base64'), sha256: sha256(module), task,
    state: { stage: 'classify', label: null, summary: null },
  });
}

export function loadArtifact(path, trustedDigest) {
  checkTrustedDigest(trustedDigest);
  const artifact = JSON.parse(readUtf8(path, ARTIFACT_BYTES));
  exactFields(artifact, ['kind', 'version', 'module', 'sha256', 'task', 'state']);
  if (artifact.kind !== kind || artifact.version !== version) throw new Error('Unsupported artifact format');
  checkTask(artifact.task);
  checkState(artifact.state);
  return { artifact, module: checkPinnedModule(artifact, trustedDigest) };
}

function checkTrustedDigest(digest) {
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error('Expected an independently trusted lowercase SHA-256');
  }
}

function checkPinnedModule(artifact, trustedDigest) {
  if (typeof artifact.module !== 'string' || !artifact.module ||
      artifact.module.length > 4 * Math.ceil(MODULE_BYTES / 3)) throw new Error('Invalid module size');
  const module = Buffer.from(artifact.module, 'base64');
  if (module.length > MODULE_BYTES || module.toString('base64') !== artifact.module) {
    throw new Error('Invalid module encoding or size');
  }
  const actualDigest = sha256(module);
  if (artifact.sha256 !== actualDigest) throw new Error('Module SHA-256 mismatch');
  if (actualDigest !== trustedDigest) throw new Error('Module SHA-256 differs from trusted digest');
  checkModuleHeader(module);
  return module;
}

export function writeArtifact(path, artifact) {
  const bytes = Buffer.from(JSON.stringify(artifact) + '\n');
  if (bytes.length > ARTIFACT_BYTES) throw new Error('Artifact exceeds size limit');
  writeFileSync(path, bytes, { flag: 'wx' });
}
