import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkLabel, checkText, loadArtifact, pack, SUMMARY_BYTES, writeArtifact,
} from './artifact.mjs';
import { checkOllamaModel, inferOllama } from './ollama.mjs';
import { invoke, withScratch } from './wasi.mjs';

function prefixBytes(text, maxBytes) {
  let result = '';
  let size = 0;
  for (const character of text) {
    size += Buffer.byteLength(character);
    if (size > maxBytes) break;
    result += character;
  }
  return result;
}

function checkRequest(state, task, request) {
  if (state.stage === 'classify' && request.length === 2 &&
      request[0] === 'classify' && request[1] === task.text) return;
  if (state.stage === 'summarize' && request.length === 4 && request[0] === 'summarize' &&
      request[1] === state.label && request[2] === task.text && request[3] === task.knowledge) return;
  throw new Error('Invalid WASI inference request');
}

function inferMock([operation, ...inputs]) {
  if (operation === 'classify') {
    const [text] = inputs;
    if (/\b(schedule|meeting|workshop|friday)\b/i.test(text)) return 'schedule';
    if (/\b(supplies|paper|markers|pens)\b/i.test(text)) return 'supplies';
    return 'other';
  }
  const [label, text, knowledge] = inputs;
  const sentence = text.trim().match(/^.*?[.!?](?=\s|$)/u)?.[0] ?? text.trim();
  return `[${label}] ${prefixBytes(sentence, 220)} Context: ${knowledge}`;
}

function nextState(state, answer, response) {
  const [stage, label, summary] = response;
  if (state.stage === 'classify' && stage === 'summarize' && response.length === 2 && label === answer) {
    return { stage, label, summary: null };
  }
  if (state.stage === 'summarize' && stage === 'done' && response.length === 3 &&
      label === state.label && summary === answer) {
    return { stage, label, summary };
  }
  throw new Error('Invalid WASI state transition');
}

export async function step(wasmtimePath, trustedDigest, path, out, infer = inferMock) {
  const { artifact, module } = loadArtifact(path, trustedDigest);
  const { state, task } = artifact;
  if (state.stage === 'done') throw new Error('Task is already done');
  if (!wasmtimePath) throw new Error('Expected an explicit Wasmtime executable path');
  const runtime = resolve(wasmtimePath);
  const next = await withScratch(out, async scratch => {
    writeFileSync(join(scratch, 'agent.wasm'), module, { flag: 'wx' });
    const header = [state.stage, state.label ?? '-'];
    const request = invoke(runtime, scratch, ['plan', ...header, task.text, task.knowledge]);
    checkRequest(state, task, request);
    const answer = await infer(request);
    if (state.stage === 'classify') checkLabel(answer);
    else checkText(answer, SUMMARY_BYTES, 'inference summary');
    return nextState(state, answer, invoke(runtime, scratch, ['apply', ...header, answer]));
  });
  writeArtifact(out, { ...artifact, state: next });
  return next;
}

function main([command, ...args]) {
  if (command === 'pack' && args.length === 3) return pack(...args);
  if (command === 'inspect' && args.length === 2) {
    const [trustedDigest, path] = args;
    return loadArtifact(path, trustedDigest).artifact.state;
  }
  if (command === 'step' && args.length >= 4) {
    const [wasmtimePath, trustedDigest, path, out, ...options] = args;
    const [backendFlag, backend, modelFlag, model] = options;
    if (options.length === 0 || (options.length === 2 && backendFlag === '--backend' && backend === 'mock')) {
      return step(wasmtimePath, trustedDigest, path, out);
    }
    if (options.length === 4 && backendFlag === '--backend' && backend === 'ollama' && modelFlag === '--model') {
      checkOllamaModel(model);
      return step(wasmtimePath, trustedDigest, path, out, request => inferOllama(model, request));
    }
  }
  throw new Error('Usage:\n' +
    '  node agent.mjs pack <trusted-module.wasm> <task.json> <new-artifact.json>\n' +
    '  node agent.mjs inspect <trusted-sha256> <artifact.json>\n' +
    '  node agent.mjs step <trusted-wasmtime-executable> <trusted-sha256> <artifact.json> <new-artifact.json>\n' +
    '    [--backend mock | --backend ollama --model <name:tag>]');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await main(process.argv.slice(2));
    if (result !== undefined) console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
