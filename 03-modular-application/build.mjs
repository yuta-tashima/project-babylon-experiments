import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { absoluteToolPath, checkModuleHeader, executablePath, MODULE_BYTES, readBounded, sha256 } from './files.mjs';

function cCompiler(sdkPath) {
  const sdk = absoluteToolPath(sdkPath, 'WASI SDK directory');
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const compiler = executablePath(join(sdk, 'bin', `clang${suffix}`), 'WASI SDK clang');
  const linker = executablePath(join(sdk, 'bin', `wasm-ld${suffix}`), 'WASI SDK linker');
  const sysroot = join(sdk, 'share', 'wasi-sysroot');
  if (!statSync(sysroot).isDirectory()) throw new Error('Expected a WASI SDK sysroot directory');
  return {
    compiler,
    flags: [
      '--no-default-config', '--target=wasm32-wasip1', `--sysroot=${sysroot}`, `-fuse-ld=${linker}`,
      '-std=c17', '-Os', '-Wall', '-Wextra', '-Werror', '-Wl,--strip-all',
    ],
  };
}

function rustCompiler(path) {
  return {
    compiler: executablePath(path, 'rustc executable'),
    flags: [
      '--target=wasm32-wasip1', '--edition=2024', '-C', 'opt-level=s',
      '-C', 'panic=abort', '-C', 'strip=symbols', '-D', 'warnings',
    ],
  };
}

function build({ compiler, flags }, source, out) {
  const scratch = mkdtempSync(join(tmpdir(), 'babylon-order-build-'));
  const target = join(scratch, 'module.wasm');
  try {
    const result = spawnSync(compiler, [...flags, source, '-o', target], {
      cwd: scratch, env: { SystemRoot: process.env.SystemRoot, TMP: scratch, TEMP: scratch, TMPDIR: scratch },
      timeout: 30_000, killSignal: 'SIGKILL', stdio: ['ignore', 'ignore', 'inherit'],
      shell: false, windowsHide: true,
    });
    if (result.error || result.status !== 0) {
      throw new Error(`Build failed (${result.error?.code ?? result.signal ?? result.status})`);
    }
    const bytes = readBounded(target, MODULE_BYTES);
    checkModuleHeader(bytes);
    writeFileSync(out, bytes, { flag: 'wx' });
    return { moduleBytes: bytes.length, trustedSha256: sha256(bytes) };
  } finally {
    rmSync(target, { force: true });
    rmdirSync(scratch);
  }
}

try {
  const args = process.argv.slice(2);
  const [tool, source, out] = args;
  if (args.length !== 3 || !['.c', '.rs'].includes(extname(source)) || extname(out) !== '.wasm') {
    throw new Error('Usage: build.mjs <absolute-wasi-sdk-dir> <source.c> <out.wasm> | <absolute-rustc> <source.rs> <out.wasm>');
  }
  const compiler = extname(source) === '.c' ? cCompiler(tool) : rustCompiler(tool);
  console.log(JSON.stringify(build(compiler, resolve(source), resolve(out))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
