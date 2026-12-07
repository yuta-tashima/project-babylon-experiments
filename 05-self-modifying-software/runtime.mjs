import { spawnSync } from 'node:child_process';
import { closeSync, fstatSync, mkdtempSync, openSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readUtf8 } from './files.mjs';

const REPLY_BYTES = 256;

// The experiment 04 file-backed WASI profile, with lookup-specific framing and scratch paths.
export function execute(runtime, work, module, request) {
  const scratch = mkdtempSync(join(work, '.wasi-'));
  const modulePath = join(scratch, 'lookup.wasm');
  const requestPath = join(scratch, 'stdin');
  const replyPath = join(scratch, 'stdout');
  let stdin;
  let stdout;
  try {
    writeFileSync(modulePath, module, { flag: 'wx', mode: 0o600 });
    writeFileSync(requestPath, request, { flag: 'wx', mode: 0o600 });
    stdin = openSync(requestPath, 'r');
    stdout = openSync(replyPath, 'wx', 0o600);
    const run = spawnSync(runtime, [
      'run', '-C', 'cache=n',
      '-W', 'fuel=1000000,max-memory-size=16777216,max-memories=1,max-instances=1,max-tables=1,max-table-elements=10000,timeout=1s',
      '-S', 'inherit-network=n,allow-ip-name-lookup=n,tcp=n,udp=n,http=n,threads=n,inherit-env=n,inherit-stderr=n,hostcall-fuel=1048576',
      '--argv0', 'babylon-lookup', 'lookup.wasm',
    ], {
      cwd: scratch, env: {}, shell: false, windowsHide: true,
      stdio: [stdin, stdout, 'ignore'], timeout: 5000, killSignal: 'SIGKILL',
    });
    if (run.error?.code === 'ETIMEDOUT') throw new Error('RUNTIME: Wasmtime subprocess timed out');
    if (fstatSync(stdout).size > REPLY_BYTES) throw new Error(`RUNTIME: WASI reply exceeds ${REPLY_BYTES} bytes`);
    if (run.error || run.status !== 0) {
      throw new Error(`RUNTIME: Wasmtime failed (${run.error?.code ?? run.signal ?? run.status})`);
    }
    return readUtf8(replyPath, REPLY_BYTES);
  } finally {
    if (stdin !== undefined) closeSync(stdin);
    if (stdout !== undefined) closeSync(stdout);
    for (const file of [modulePath, requestPath, replyPath]) rmSync(file, { force: true });
    rmdirSync(scratch);
  }
}
