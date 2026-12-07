import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, rmdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { absoluteToolPath, checkModuleHeader, executablePath, MODULE_BYTES, readBounded, sha256, writeNew } from './files.mjs';

export function buildWasi(sdkPath, source, out) {
  const sdk = absoluteToolPath(sdkPath, 'WASI SDK directory');
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const compiler = executablePath(join(sdk, 'bin', `clang${suffix}`), 'WASI SDK clang');
  const linker = executablePath(join(sdk, 'bin', `wasm-ld${suffix}`), 'WASI SDK linker');
  const sysroot = join(sdk, 'share', 'wasi-sysroot');
  if (!statSync(sysroot).isDirectory()) throw new Error('Expected a WASI SDK sysroot directory');

  const scratch = mkdtempSync(join(tmpdir(), 'babylon-reconcile-build-'));
  const target = join(scratch, 'module.wasm');
  try {
    const result = spawnSync(compiler, [
      '--no-default-config', '--target=wasm32-wasip1', `--sysroot=${sysroot}`, `-fuse-ld=${linker}`,
      '-std=c17', '-Os', '-Wall', '-Wextra', '-Werror', '-Wl,--strip-all', source, '-o', target,
    ], {
      cwd: scratch, env: { SystemRoot: process.env.SystemRoot, TMP: scratch, TEMP: scratch, TMPDIR: scratch },
      timeout: 30_000, killSignal: 'SIGKILL', stdio: ['ignore', 'ignore', 'inherit'],
      shell: false, windowsHide: true,
    });
    if (result.error || result.status !== 0) {
      throw new Error(`Compiler failed (${result.error?.code ?? result.signal ?? result.status})`);
    }
    const bytes = readBounded(target, MODULE_BYTES);
    checkModuleHeader(bytes);
    writeNew(out, bytes);
    return { moduleBytes: bytes.length, moduleSha256: sha256(bytes) };
  } finally {
    rmSync(target, { force: true });
    rmdirSync(scratch);
  }
}
