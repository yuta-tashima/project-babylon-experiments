import { spawn } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, opendirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildWasi } from './build.mjs';
import { checkTrustedDigest, executablePath, readUtf8, writeNew } from './files.mjs';
import {
  MAX_RECORDS, MAX_SHARDS, aggregate, encode, guestRequest, guestResult, loadPinnedModule, makePlan, makeReceipt,
  readReceipt, readTask, validShardId, verifyReceipt,
} from './protocol.mjs';
import { exclusive, execute, publish, workspace } from './runtime.mjs';

const script = fileURLToPath(import.meta.url);
const moduleName = 'aggregate.wasm';
const receiptName = 'receipt.json';
const gateName = 'release';

function countArg(value, min, max, name) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || String(number) !== value || number < min || number > max) {
    throw new Error(`USAGE: ${name} must be a decimal integer in ${min}..${max}`);
  }
  return number;
}

function planFor(buildDir, pin, records, shards) {
  const count = countArg(records, 0, MAX_RECORDS, 'records');
  const shardCount = countArg(shards, 1, MAX_SHARDS, 'shards');
  const module = loadPinnedModule(join(workspace(buildDir), moduleName), pin);
  return makePlan(count, shardCount, module, pin);
}

async function worker([wasmtime, modulePin, id, inputSha256, taskSha256, gate, fuel]) {
  const work = process.cwd();
  workspace(dirname(work));
  if (!validShardId(id) || ![`${id}-attempt-1`, `${id}-attempt-2`].includes(basename(work)) ||
      !lstatSync(work).isDirectory() || !['wait', 'go'].includes(gate) || !['normal', 'low-fuel'].includes(fuel)) {
    throw new Error('WORKER: invalid scratch directory or execution profile');
  }
  for (const pin of [modulePin, inputSha256, taskSha256]) checkTrustedDigest(pin);
  const task = readTask(join(work, 'task.json'), { modulePin, id, inputSha256, taskSha256 });
  const runtime = executablePath(wasmtime, 'Wasmtime executable');
  const reply = execute(runtime, work, task.module, guestRequest(task.input.values), fuel === 'low-fuel');
  const result = guestResult(reply, task.input.values.length);
  if (gate === 'wait') {
    const deadline = process.hrtime.bigint() + 8_000_000_000n;
    while (!existsSync(join(work, gateName))) {
      if (process.hrtime.bigint() >= deadline) throw new Error('WORKER_GATE: release timed out');
      await delay(10);
    }
  }
  publish(join(work, receiptName), encode(makeReceipt(task, result)));
}

function launch(args, cwd, event, now) {
  const stderr = openSync(join(cwd, 'worker.stderr'), 'wx', 0o600);
  try {
    const child = spawn(process.execPath, [script, 'worker', ...args], {
      cwd, shell: false, windowsHide: true, stdio: ['ignore', 'ignore', stderr],
      env: { SystemRoot: process.env.SystemRoot, TMP: cwd, TEMP: cwd, TMPDIR: cwd },
      timeout: 16_000, killSignal: 'SIGKILL',
    });
    event.pid = child.pid ?? null;
    event.startedUs = now();
    return new Promise(resolveExit => {
      let spawnError;
      child.once('error', error => { spawnError = error.code ?? error.message; });
      child.once('close', (status, signal) => {
        event.endedUs = now();
        resolveExit(spawnError ?? signal ?? status);
      });
    });
  } finally {
    closeSync(stderr);
  }
}

function collector(plan) {
  const expected = new Map(plan.jobs.map(job => [job.input.shardId, job]));
  const accepted = new Map();
  return {
    accept(path, assignedId) {
      const { claim, wire } = readReceipt(path);
      const id = claim.shardId;
      const job = expected.get(id);
      if (!job) throw new Error(`UNEXPECTED_RECEIPT: ${id}`);
      if (assignedId !== undefined && id !== assignedId) throw new Error(`RECEIPT_IDENTITY: expected ${assignedId}, got ${id}`);
      if (accepted.has(id)) throw new Error(`DUPLICATE_RECEIPT: ${id}`);
      verifyReceipt(claim, job, plan.modulePin);
      accepted.set(id, claim.result);
      return wire;
    },
    finish() {
      return aggregate(plan, accepted);
    },
  };
}

async function dispatch(runtime, work, plan, parallel, mode) {
  if (existsSync(join(work, 'aggregate.json')) || existsSync(join(work, 'evidence.json'))) {
    throw new Error('WORKSPACE: dispatch requires a fresh workspace');
  }
  const receipts = join(work, 'receipts');
  mkdirSync(receipts);
  const collect = collector(plan);
  const origin = process.hrtime.bigint();
  const now = () => Number((process.hrtime.bigint() - origin) / 1000n);
  const evidence = {
    coordinatorPid: process.pid, mode, parallel, attempts: [], collectionOrder: [], gateReleasedUs: null,
    oracleChecks: 0, verificationWasiRuns: 0, error: null,
  };

  const firstWorker = join(work, 'shard-00-attempt-1');
  async function attempt(job, number) {
    const id = job.input.shardId;
    const evidenceDirectory = `${id}-attempt-${number}`;
    const cwd = join(work, evidenceDirectory);
    const gated = mode === 'demo' && id === 'shard-00' && number === 1;
    const injected = mode === 'demo' && id === 'shard-02' && number === 1;
    mkdirSync(cwd);
    writeNew(join(cwd, 'task.json'), injected ? job.wire.slice(0, 20) : job.wire);
    const event = { shardId: id, attempt: number, directory: evidenceDirectory, gated, injected };
    evidence.attempts.push(event);
    try {
      event.status = await launch([runtime, plan.modulePin, id, job.inputSha256, job.taskSha256,
        gated ? 'wait' : 'go', mode === 'low-fuel' ? 'low-fuel' : 'normal'], cwd, event, now);
      const resultPath = join(cwd, receiptName);
      if (event.status !== 0 || !existsSync(resultPath)) {
        event.error = event.status === 0 ? 'MISSING_RECEIPT: worker exited successfully without a receipt' :
          readUtf8(join(cwd, 'worker.stderr'), 8192).trim() || `WORKER_FAILED: status ${event.status}`;
        return job;
      }
      const wire = collect.accept(resultPath, id);
      publish(join(receipts, `${id}.json`), wire);
      evidence.oracleChecks++;
      event.acceptedUs = now();
      evidence.collectionOrder.push(id);
      return null;
    } finally {
      if (mode === 'demo' && id === 'shard-01' && number === 1) {
        writeNew(join(firstWorker, gateName), '');
        evidence.gateReleasedUs = now();
      }
    }
  }

  async function round(jobs, number) {
    const failed = [];
    for (let i = 0; i < jobs.length; i += parallel) {
      const batch = jobs.slice(i, i + parallel);
      const outcomes = await Promise.allSettled(batch.map(job => attempt(job, number)));
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') throw outcome.reason;
        if (outcome.value) failed.push(outcome.value);
      }
    }
    return failed;
  }

  let outcome;
  try {
    const failed = await round(plan.jobs, 1);
    const stillMissing = await round(failed, 2);
    if (stillMissing.length) {
      const details = evidence.attempts.filter(event => event.attempt === 2 && event.error)
        .map(event => `${event.shardId}: ${event.error}`).join('\n');
      throw new Error(`MISSING_RECEIPT after retry\n${details}`);
    }
    outcome = collect.finish();
  } catch (error) {
    evidence.error = error.message;
    throw error;
  } finally {
    publish(join(work, 'evidence.json'), encode(evidence));
  }
  publish(join(work, 'aggregate.json'), encode(outcome));
  return { result: outcome.result, oracleChecks: evidence.oracleChecks, verificationWasiRuns: 0 };
}

function collectFromDisk(work, plan) {
  const receipts = join(work, 'receipts');
  if (!lstatSync(receipts).isDirectory()) throw new Error('RECEIPT_DIRECTORY: expected a non-linked receipts directory');
  const directory = opendirSync(receipts);
  const paths = [];
  try {
    for (let entry; (entry = directory.readSync()) !== null;) {
      if (!entry.isFile() || !/^[a-z0-9-]{1,64}\.json$/u.test(entry.name) || paths.length === 2 * MAX_SHARDS) {
        throw new Error('RECEIPT_DIRECTORY: invalid entry or too many receipts');
      }
      paths.push(join(receipts, entry.name));
    }
  } finally {
    directory.closeSync();
  }
  const collect = collector(plan);
  for (const path of paths.sort()) collect.accept(path);
  const outcome = collect.finish();
  publish(join(work, 'aggregate.json'), encode(outcome));
  return { result: outcome.result, oracleChecks: paths.length, verificationWasiRuns: 0 };
}

async function main([command, ...args]) {
  if (command === 'build' && args.length === 2) {
    const [sdk, path] = args;
    const work = workspace(path);
    return exclusive(work, () => buildWasi(sdk, join(dirname(script), 'aggregate.c'), join(work, moduleName)));
  }
  if (command === 'worker' && args.length === 7) return worker(args);
  if (command === 'run' && (args.length === 7 || args.length === 8)) {
    const [wasmtime, path, buildDir, pin, records, shards, workers, mode = 'normal'] = args;
    const work = workspace(path);
    if (work === workspace(buildDir)) throw new Error('WORKSPACE: use separate build and dispatch directories');
    const plan = planFor(buildDir, pin, records, shards);
    const parallel = countArg(workers, 1, plan.jobs.length, 'workers');
    if (!['normal', 'demo', 'low-fuel'].includes(mode)) throw new Error('USAGE: unknown execution profile');
    if (mode === 'demo' && (plan.jobs.length < 3 || parallel < 2)) {
      throw new Error('USAGE: demo requires at least three shards and two worker slots');
    }
    const runtime = executablePath(wasmtime, 'Wasmtime executable');
    return exclusive(work, () => dispatch(runtime, work, plan, parallel, mode));
  }
  if (command === 'collect' && args.length === 5) {
    const [path, buildDir, pin, records, shards] = args;
    const work = workspace(path);
    return exclusive(work, () => collectFromDisk(work, planFor(buildDir, pin, records, shards)));
  }
  throw new Error('USAGE: build <absolute-wasi-sdk> <workspace> | run <absolute-wasmtime> <workspace> ' +
    '<build-workspace> <module-pin> ' +
    '<records> <shards> <workers> [demo|low-fuel] | collect <workspace> <build-workspace> <module-pin> <records> <shards>');
}

try {
  const result = await main(process.argv.slice(2));
  if (result !== undefined) process.stdout.write(encode(result));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
