import { spawnSync } from 'node:child_process';
import { closeSync, fstatSync, mkdtempSync, openSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executablePath, readUtf8 } from './files.mjs';

export const REPLY_BYTES = 128;

export function replay(wasmtime, module, input) {
  const runtime = executablePath(wasmtime, 'Wasmtime executable');
  const scratch = mkdtempSync(join(tmpdir(), 'babylon-reconcile-'));
  const modulePath = join(scratch, 'reconcile.wasm');
  const requestPath = join(scratch, 'stdin');
  const replyPath = join(scratch, 'stdout');
  let stdin;
  let stdout;
  try {
    // Redirect through regular files so the host can check reply size before reading.
    writeFileSync(modulePath, module, { flag: 'wx', mode: 0o600 });
    writeFileSync(requestPath, input, { flag: 'wx', mode: 0o600 });
    stdin = openSync(requestPath, 'r');
    stdout = openSync(replyPath, 'wx', 0o600);
    const run = spawnSync(runtime, [
      'run', '-C', 'cache=n',
      '-W', 'fuel=1000000,max-memory-size=16777216,max-memories=1,max-instances=1,max-tables=1,max-table-elements=10000,timeout=1s',
      '-S', 'inherit-network=n,allow-ip-name-lookup=n,tcp=n,udp=n,http=n,threads=n,inherit-env=n,inherit-stderr=n,hostcall-fuel=1048576',
      '--argv0', 'babylon-reconciliation', 'reconcile.wasm',
    ], {
      cwd: scratch, env: {}, shell: false, windowsHide: true,
      stdio: [stdin, stdout, 'ignore'], timeout: 5000, killSignal: 'SIGKILL',
    });
    if (run.error?.code === 'ETIMEDOUT') throw new Error('Wasmtime subprocess timed out');
    if (fstatSync(stdout).size > REPLY_BYTES) throw new Error(`WASI reply exceeds ${REPLY_BYTES} bytes`);
    if (run.error || run.status !== 0) {
      throw new Error(`Wasmtime failed (${run.error?.code ?? run.signal ?? run.status})`);
    }
    return readUtf8(replyPath, REPLY_BYTES);
  } finally {
    if (stdin !== undefined) closeSync(stdin);
    if (stdout !== undefined) closeSync(stdout);
    for (const file of [modulePath, requestPath, replyPath]) rmSync(file, { force: true });
    rmdirSync(scratch);
  }
}
