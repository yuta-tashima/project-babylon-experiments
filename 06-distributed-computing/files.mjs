import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export const MODULE_BYTES = 256 * 1024;

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const wasmHeader = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function readBounded(path, limit) {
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

export function writeNew(path, bytes) {
  const fd = openSync(path, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
}

export function checkModuleHeader(bytes) {
  if (!bytes.subarray(0, wasmHeader.length).equals(wasmHeader)) throw new Error('Invalid core WASM header');
}

export function checkTrustedDigest(pin) {
  if (typeof pin !== 'string' || !/^[0-9a-f]{64}$/u.test(pin)) {
    throw new Error('DIGEST: expected a lowercase SHA-256 pin');
  }
}

export function absoluteToolPath(path, label) {
  if (!isAbsolute(path) || (process.platform === 'win32' && !/^[a-z]:[\\/]/iu.test(path))) {
    throw new Error(`Expected an absolute ${label} path`);
  }
  return path;
}

export function executablePath(path, label) {
  const absolute = absoluteToolPath(path, label);
  if (!statSync(absolute).isFile()) throw new Error(`Expected a regular file for ${label}`);
  return absolute;
}
