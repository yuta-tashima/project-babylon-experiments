import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { inferOllama } from './ollama.mjs';

const model = 'example:installed';
const classify = ['classify', '研修を金曜日に変更してください。'];
const summarize = ['summarize', 'schedule', classify[1], '日程変更には担当者の承認が必要です。'];

function reply(content, fields = {}) {
  return Buffer.from(JSON.stringify({
    model: `${model}:local`, done: true, done_reason: 'stop',
    message: { role: 'assistant', content: JSON.stringify(content) }, ...fields,
  }));
}

function fakeHttp(chunks, { status = 200, headers = {} } = {}) {
  const calls = [];
  const response = Object.assign(Readable.from(chunks), {
    statusCode: status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
  return {
    calls, response,
    transport(url, options, callback) {
      const request = new EventEmitter();
      request.end = body => {
        calls.push({ url, options, body });
        callback(response);
      };
      return request;
    },
  };
}

test('each stage sends one bounded chat request to loopback with a local model', async () => {
  for (const [plan, result, input, predictionLimit] of [
    [classify, { label: 'schedule' }, { text: classify[1] }, 24],
    [summarize, { summary: '研修を金曜日に変更するには担当者の承認が必要です。' },
      { label: 'schedule', text: summarize[2], knowledge: summarize[3] }, 128],
  ]) {
    const bytes = reply(result);
    const multibyte = bytes.indexOf(Buffer.from('研'));
    const split = multibyte === -1 ? bytes.length : multibyte + 1;
    const fake = fakeHttp([bytes.subarray(0, split), bytes.subarray(split)]);
    assert.equal(await inferOllama(model, plan, fake.transport), Object.values(result)[0]);
    assert.equal(fake.calls.length, 1);
    const [{ url, options, body }] = fake.calls;
    assert.equal(url, 'http://127.0.0.1:11434/api/chat');
    assert.equal(options.method, 'POST');
    assert.equal(options.agent, false);
    assert.equal(options.maxHeaderSize, 8192);
    assert.equal(options.headers['Content-Length'], body.length);
    const payload = JSON.parse(body);
    assert.equal(payload.model, `${model}:local`);
    assert.equal(payload.stream, false);
    assert.equal(payload.think, false);
    assert.equal(payload.keep_alive, 0);
    assert.equal(Object.hasOwn(payload, 'tools'), false);
    assert.deepEqual(payload.options, { temperature: 0, num_ctx: 2048, num_predict: predictionLimit });
    assert.deepEqual(payload.format.required, Object.keys(result));
    assert.deepEqual(JSON.parse(payload.messages[1].content), input);
  }
});

test('rejects nonlocal, implicit and oversized inputs before HTTP', async () => {
  const transport = () => assert.fail('unexpected HTTP request');
  for (const name of ['', 'example', 'vendor.example/example:tag', 'example:cloud',
    'example:tag-cloud', 'example:tag:local', 'example:tag\n']) {
    await assert.rejects(inferOllama(name, classify, transport), /explicit Ollama model/);
  }
  await assert.rejects(inferOllama(model, ['classify', '界'.repeat(3000)], transport), /request exceeds byte limit/);
});

test('rejects redirects and missing models without a second request', async () => {
  for (const status of [302, 404]) {
    const fake = fakeHttp([], { status, headers: { location: 'http://example.test' } });
    await assert.rejects(inferOllama(model, classify, fake.transport), new RegExp(`HTTP ${status}`));
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.response.destroyed, true);
  }
});

test('bounds the response body and requires JSON encoded in UTF-8', async () => {
  const valid = reply({ label: 'schedule' });
  for (const [chunks, headers, error] of [
    [[valid], { 'content-type': 'application/x-ndjson' }, /Expected an Ollama JSON response/],
    [[valid], { 'content-length': '16385' }, /response exceeds byte limit/],
    [[Buffer.alloc(16 * 1024), Buffer.from('x')], {}, /response exceeds byte limit/],
    [[Buffer.from([0xff])], {}, /not valid for encoding utf-8/i],
    [[Buffer.from('{')], {}, SyntaxError],
  ]) {
    const fake = fakeHttp(chunks, { headers });
    await assert.rejects(inferOllama(model, classify, fake.transport), error);
    assert.equal(fake.response.destroyed, true);
  }
});

test('the request deadline also applies while reading the response', async t => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 60_000);
    return controller.signal;
  });
  const response = Object.assign(new Readable({
    read() {
      this.push(Buffer.from('{'));
      controller.abort();
    },
  }), { statusCode: 200, headers: { 'content-type': 'application/json' } });
  const transport = (_url, { signal }, callback) => {
    const request = new EventEmitter();
    request.end = () => callback(response);
    signal.addEventListener('abort', () => response.destroy(new Error('aborted')), { once: true });
    return request;
  };
  await assert.rejects(inferOllama(model, classify, transport), /timed out after 60000 ms/);
  assert.equal(response.destroyed, true);
});

test('rejects incomplete, remote, malformed and tool-call replies', async () => {
  const label = { label: 'schedule' };
  for (const fields of [
    { done: false }, { done_reason: 'length' }, { model: 'different:tag:local' },
    { remote_host: 'https://example.test' }, { remote_model: 'example:cloud' },
    { message: { role: 'assistant', content: JSON.stringify(label), tool_calls: [{}] } },
  ]) {
    const fake = fakeHttp([reply(label, fields)]);
    await assert.rejects(inferOllama(model, classify, fake.transport), /Invalid or incomplete Ollama chat reply/);
  }
  const extra = fakeHttp([reply({ ...label, extra: 'other' })]);
  await assert.rejects(inferOllama(model, classify, extra.transport), /Unexpected JSON fields/);
  const badLabel = fakeHttp([reply({ label: 'Schedule' })]);
  await assert.rejects(inferOllama(model, classify, badLabel.transport), /Invalid label/);
});

test('validates single-line summary bytes without modifying the text', async () => {
  const limit = '界'.repeat(170) + 'é';
  const valid = fakeHttp([reply({ summary: limit })]);
  assert.equal(await inferOllama(model, summarize, valid.transport), limit);
  for (const summary of [limit + 'x', 'line\nbreak', 'line\u2028break', '\ud800', '  ', 42]) {
    const invalid = fakeHttp([reply({ summary })]);
    await assert.rejects(inferOllama(model, summarize, invalid.transport), /Invalid inference summary/);
  }
});
