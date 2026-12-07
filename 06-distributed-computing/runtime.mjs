import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, rmSync, rmdirSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBounded, readUtf8, writeNew } from './files.mjs';
import { REPLY_BYTES } from './protocol.mjs';

const sandbox = fileURLToPath(new URL('./.sandbox', import.meta.url));

export function workspace(path) {
  const work = resolve(path);
  if (dirname(work) !== sandbox || !/^distributed-[a-zA-Z0-9-]+$/u.test(basename(work)) ||
      !lstatSync(sandbox).isDirectory() || !lstatSync(work).isDirectory()) {
    throw new Error('WORKSPACE: use an existing non-linked .sandbox/distributed-* directory');
  }
  return work;
}

export async function exclusive(work, action) {
  const lock = join(work, '.lock');
  mkdirSync(lock);
  try {
    return await action();
  } finally {
    rmdirSync(lock);
  }
}

export function publish(path, bytes) {
  const stage = join(dirname(path), `.stage-${randomUUID()}`);
  const fd = openSync(stage, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(stage, path);
  } finally {
    rmSync(stage);
  }
}

// File-backed stdio follows experiments 04 and 05 on managed Windows.
export function execute(runtime, work, module, request, lowFuel) {
  const scratch = mkdtempSync(join(work, '.wasi-'));
  const modulePath = join(scratch, 'aggregate.wasm');
  const requestPath = join(scratch, 'stdin');
  const replyPath = join(scratch, 'stdout');
  const errorPath = join(scratch, 'stderr');
  const handles = [];
  try {
    writeNew(modulePath, module);
    writeNew(requestPath, request);
    handles.push(openSync(requestPath, 'r'));
    handles.push(openSync(replyPath, 'wx', 0o600));
    handles.push(openSync(errorPath, 'wx', 0o600));
    const core = `fuel=${lowFuel ? 1 : 1_000_000},max-memory-size=16777216,max-memories=1,` +
      'max-instances=1,max-tables=1,max-table-elements=10000,timeout=1s';
    const wasi = 'inherit-network=n,allow-ip-name-lookup=n,tcp=n,udp=n,http=n,threads=n,' +
      'inherit-env=n,inherit-stderr=n,hostcall-fuel=1048576';
    const run = spawnSync(runtime, ['run', '-C', 'cache=n', '-W', core, '-S', wasi,
      '--argv0', 'babylon-aggregate', 'aggregate.wasm'], {
      cwd: scratch, env: {}, shell: false, windowsHide: true, stdio: handles, timeout: 5000, killSignal: 'SIGKILL',
    });
    if (run.error?.code === 'ETIMEDOUT') throw new Error('RUNTIME: Wasmtime subprocess timed out');
    if (run.error || run.status !== 0) {
      const diagnostic = readUtf8(errorPath, 8192).trim();
      throw new Error(`RUNTIME: Wasmtime failed (${run.error?.code ?? run.signal ?? run.status})\n${diagnostic}`);
    }
    return readBounded(replyPath, REPLY_BYTES);
  } finally {
    for (const handle of handles) closeSync(handle);
    for (const path of [modulePath, requestPath, replyPath, errorPath]) rmSync(path, { force: true });
    rmdirSync(scratch);
  }
}
