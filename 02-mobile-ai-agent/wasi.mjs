import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readUtf8 } from './artifact.mjs';

const scratchFiles = ['agent.wasm', 'stdin', 'stdout'];

export async function withScratch(out, callback) {
  const scratch = mkdtempSync(join(dirname(resolve(out)), '.babylon-agent-'));
  try {
    return await callback(scratch);
  } finally {
    for (const file of scratchFiles) rmSync(join(scratch, file), { force: true });
    rmdirSync(scratch);
  }
}

export function invoke(runtime, scratch, lines) {
  const stdin = join(scratch, 'stdin');
  const stdout = join(scratch, 'stdout');
  writeFileSync(stdin, lines.join('\n') + '\n');
  const input = openSync(stdin, 'r');
  let output;
  try {
    // Regular file descriptors also work in Windows environments that restrict child pipes.
    output = openSync(stdout, 'w');
    const result = spawnSync(runtime, [
      'run', '-C', 'cache=n', '-W',
      'fuel=1000000,max-memory-size=16777216,max-memories=1,max-instances=1,timeout=1s',
      '-S', 'inherit-network=n,tcp=n,udp=n,http=n,inherit-env=n',
      join(scratch, 'agent.wasm'),
    ], {
      cwd: scratch, env: {}, timeout: 5_000, killSignal: 'SIGKILL', stdio: [input, output, 'ignore'],
      windowsHide: true, shell: false,
    });
    if (result.error || result.status !== 0) {
      throw new Error(`Wasmtime failed: ${result.error?.message ?? result.signal ?? result.status}`);
    }
  } finally {
    closeSync(input);
    if (output !== undefined) closeSync(output);
  }
  const wire = readUtf8(stdout, 2048);
  if (!wire.endsWith('\n')) throw new Error('Invalid WASI response framing');
  return wire.slice(0, -1).split('\n');
}
