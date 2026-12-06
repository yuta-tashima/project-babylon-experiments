import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { step } from './agent.mjs';
import { ARTIFACT_BYTES, MODULE_BYTES, pack, sha256 } from './artifact.mjs';
import { invoke, withScratch } from './wasi.mjs';

const [moduleArg, runtimeArg] = process.argv.slice(2);
if (process.argv.length !== 4 || !moduleArg || !runtimeArg) {
  throw new Error('Usage: node test.mjs <trusted-module.wasm> <trusted-wasmtime-executable>');
}
const modulePath = resolve(moduleArg);
const runtime = resolve(runtimeArg);
const host = fileURLToPath(new URL('agent.mjs', import.meta.url));
const sample = fileURLToPath(new URL('sample.json', import.meta.url));
const sandbox = fileURLToPath(new URL('../.sandbox', import.meta.url));
mkdirSync(sandbox, { recursive: true });
const scratchRoot = realpathSync(sandbox);
const work = mkdtempSync(join(scratchRoot, 'mobile-agent-test-'));
const missingRuntime = join(work, 'missing-wasmtime');
after(() => {
  assert.equal(dirname(realpathSync(work)), scratchRoot);
  rmSync(work, { recursive: true });
});

function cli(args, cwd, error) {
  const stdout = join(work, 'stdout');
  const stderr = join(work, 'stderr');
  const output = openSync(stdout, 'w');
  const diagnostic = openSync(stderr, 'w');
  let result;
  try {
    result = spawnSync(process.execPath, [host, ...args], {
      cwd, timeout: 20_000, windowsHide: true, stdio: ['ignore', output, diagnostic],
    });
  } finally {
    closeSync(output);
    closeSync(diagnostic);
  }
  assert.ifError(result.error);
  const message = readFileSync(stderr, 'utf8');
  const printed = readFileSync(stdout, 'utf8');
  assert.equal(result.status, error ? 1 : 0, message || printed);
  if (error) assert.match(message, error);
  return { pid: result.pid, state: printed ? JSON.parse(printed) : undefined };
}

const pin = sha256(readFileSync(modulePath));
const start = join(work, 'start.json');
cli(['pack', modulePath, sample, start], work);
const startBytes = readFileSync(start);
const initial = JSON.parse(startBytes);
const checkpointState = { stage: 'summarize', label: 'schedule', summary: null };
const summary = '[schedule] Move the workshop to Friday. Context: Workshop coordinators approve timetable changes.';

test('moves a checkpoint and resumes it in a fresh process and directory', () => {
  const source = join(work, 'source');
  const destination = join(work, 'destination');
  mkdirSync(source);
  mkdirSync(destination);
  const first = cli(['step', runtime, pin, start, 'checkpoint.json', '--backend', 'mock'], source);
  assert.deepEqual(first.state, checkpointState);
  const checkpoint = join(destination, 'checkpoint.json');
  renameSync(join(source, 'checkpoint.json'), checkpoint);
  assert.deepEqual(readdirSync(destination), ['checkpoint.json']);
  const checkpointBytes = readFileSync(checkpoint);
  assert.deepEqual(cli(['inspect', pin, 'checkpoint.json'], destination).state, checkpointState);
  const second = cli(['step', relative(destination, runtime), pin, 'checkpoint.json', 'done.json'], destination);
  assert.notEqual(first.pid, second.pid);
  const done = { stage: 'done', label: 'schedule', summary };
  assert.deepEqual(second.state, done);
  assert.deepEqual(JSON.parse(readFileSync(join(destination, 'done.json'))), { ...initial, state: done });
  assert.deepEqual(readFileSync(checkpoint), checkpointBytes);
  assert.deepEqual(readFileSync(start), startBytes);
  cli(['step', missingRuntime, pin, 'done.json', 'later.json'], destination, /already done/);
  assert.deepEqual(readdirSync(destination).sort(), ['checkpoint.json', 'done.json']);
});

test('rejects tampering even when the artifact digest is recomputed', () => {
  const file = join(work, 'tampered.json');
  const out = join(work, 'rejected.json');
  const changed = Buffer.from(initial.module, 'base64');
  changed[changed.length - 1] ^= 1;
  const module = changed.toString('base64');
  const args = ['step', missingRuntime, pin, file, out];
  writeFileSync(file, JSON.stringify({ ...initial, module }));
  cli(args, work, /Module SHA-256 mismatch/);
  writeFileSync(file, JSON.stringify({ ...initial, module, sha256: sha256(changed) }));
  cli(args, work, /differs from trusted digest/);
  cli(['step', missingRuntime, '-', start, out], work, /independently trusted/);
  assert.equal(existsSync(out), false);
});

test('validates schema, UTF-8, file size and canonical base64 before execution', async () => {
  const file = join(work, 'invalid.json');
  const out = join(work, 'rejected-invalid.json');
  const cases = [
    [{ ...initial, version: 2 }, /Unsupported artifact format/],
    [{ ...initial, backend: 'ollama' }, /Unexpected JSON fields/],
    [{ ...initial, state: { ...checkpointState, summary } }, /Invalid summarize state/],
    [{ ...initial, task: { ...initial.task, text: 'é'.repeat(513) } }, /Invalid text/],
    [{ ...initial, task: { ...initial.task, text: 'line\nbreak' } }, /Invalid text/],
    [{ ...initial, task: { ...initial.task, knowledge: '\ud800' } }, /Invalid knowledge/],
    [{ ...initial, module: initial.module + ' ' }, /Invalid module encoding or size/],
    [{ ...initial, module: Buffer.alloc(MODULE_BYTES + 1).toString('base64') }, /Invalid module encoding or size/],
  ];
  for (const [value, pattern] of cases) {
    writeFileSync(file, JSON.stringify(value));
    await assert.rejects(step(missingRuntime, pin, file, out), pattern);
  }
  writeFileSync(file, Buffer.alloc(ARTIFACT_BYTES + 1));
  await assert.rejects(step(missingRuntime, pin, file, out), /File exceeds size limit/);
  writeFileSync(file, Buffer.from([0xff]));
  await assert.rejects(step(missingRuntime, pin, file, out), /not valid for encoding utf-8/i);
  assert.equal(existsSync(out), false);
});

test('accepts byte-limit UTF-8 input and bounds the mock summary', async () => {
  const task = join(work, 'limits-task.json');
  const artifact = join(work, 'limits-start.json');
  const checkpoint = join(work, 'limits-checkpoint.json');
  const knowledge = 'é'.repeat(128);
  writeFileSync(task, JSON.stringify({ text: '界'.repeat(341) + '!', knowledge }));
  pack(modulePath, task, artifact);
  await step(runtime, pin, artifact, checkpoint);
  const done = await step(runtime, pin, checkpoint, join(work, 'limits-done.json'));
  assert.deepEqual(done, {
    stage: 'done', label: 'other', summary: `[other] ${'界'.repeat(73)} Context: ${knowledge}`,
  });
});

test('inspection validates the envelope without executing the guest', () => {
  const headerOnly = Buffer.from('0061736d01000000', 'hex');
  const digest = sha256(headerOnly);
  const file = join(work, 'inspect-only.json');
  writeFileSync(file, JSON.stringify({ ...initial, module: headerOnly.toString('base64'), sha256: digest }));
  assert.deepEqual(cli(['inspect', digest, file], work).state, initial.state);
  const out = join(work, 'rejected-empty-guest.json');
  cli(['step', runtime, digest, file, out], work, /Invalid WASI response framing|Wasmtime failed/);
  assert.equal(existsSync(out), false);
});

test('the guest rejects invalid requests and oversized replies', async () => {
  await withScratch(join(work, 'unused.json'), scratch => {
    writeFileSync(join(scratch, 'agent.wasm'), Buffer.from(initial.module, 'base64'));
    for (const lines of [
      ['apply', 'classify', '-', 'unknown'],
      ['apply', 'summarize', '-', 'summary'],
      ['apply', 'summarize', 'schedule', 'summary', 'extra'],
      ['apply', 'summarize', 'schedule', 'x'.repeat(513)],
    ]) {
      assert.throws(() => invoke(runtime, scratch, lines), /Wasmtime failed: 64$/);
    }
  });
});

test('retries are deterministic and inference failure preserves the checkpoint', async () => {
  const checkpoint = join(work, 'retry-checkpoint.json');
  const retry = join(work, 'retry.json');
  await step(runtime, pin, start, checkpoint);
  await step(runtime, pin, start, retry);
  const before = readFileSync(checkpoint);
  assert.deepEqual(readFileSync(retry), before);
  await assert.rejects(step(runtime, pin, start, retry), { code: 'EEXIST' });

  const failed = join(work, 'failed.json');
  const files = readdirSync(work);
  await assert.rejects(step(runtime, pin, checkpoint, failed, async request => {
    assert.deepEqual(request, ['summarize', 'schedule', initial.task.text, initial.task.knowledge]);
    throw new Error('Simulated inference failure');
  }), /Simulated inference failure/);
  await assert.rejects(step(runtime, pin, checkpoint, failed, async () => 'line\nbreak'), /Invalid inference summary/);
  assert.deepEqual(readFileSync(checkpoint), before);
  assert.deepEqual(readFileSync(retry), before);
  assert.deepEqual(readFileSync(start), startBytes);
  assert.deepEqual(readdirSync(work), files);
});

test('CLI requires an explicit local model when selecting Ollama', () => {
  const out = join(work, 'rejected-option.json');
  const args = ['step', missingRuntime, pin, start, out];
  for (const options of [
    ['--backend', 'ollama'],
    ['--backend', 'mock', '--model', 'example:tag'],
    ['--model', 'example:tag'],
  ]) cli([...args, ...options], work, /Usage:/);
  cli([...args, '--backend', 'ollama', '--model', 'example:cloud'], work, /explicit Ollama model/);
  assert.equal(existsSync(out), false);
});
