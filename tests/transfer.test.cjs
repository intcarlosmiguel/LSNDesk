'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
globalThis.crypto = require('node:crypto').webcrypto;
const {LSNFileTransfer} = require('../lsndesk/static/transfer.js');
const tick = () => new Promise(resolve => setImmediate(resolve));
class Channel extends EventTarget {
  readyState = 'open'; bufferedAmount = 0; messages = [];
  send(value) {
    this.messages.push(value);
    const copy = structuredClone(value);
    queueMicrotask(() => { if (this.other.readyState === 'open') this.other.onmessage?.({data: copy}); });
  }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed'; this.dispatchEvent(new Event('close')); this.onclose?.();
  }
}
function pair(t, leftHooks = {}, rightHooks = {}) {
  const left = new Channel(), right = new Channel(); left.other = right; right.other = left;
  const a = new LSNFileTransfer(left, leftHooks), b = new LSNFileTransfer(right, rightHooks);
  t.after(() => { a.close(); b.close(); left.close(); right.close(); });
  return {a, b, left, right};
}
function file(bytes, name = 'example.bin') {
  const blob = new Blob([bytes]); return {name, size: blob.size, slice: (...args) => blob.slice(...args)};
}

test('no bytes before consent; exact multi-chunk delivery and confirmation', async t => {
  let result;
  const {a, b, left} = pair(t, {}, {received: (name, blob) => { result = {name, blob}; }});
  const bytes = new Uint8Array(100000); crypto.getRandomValues(bytes.subarray(0, 50000));
  a.offer(file(bytes, '../example.bin')); await tick();
  assert.equal(b.rx.accepted, false); assert.equal(left.messages.length, 1);
  assert.equal(b.rx.name, 'example.bin'); b.accept();
  for (let i = 0; i < 100 && !result; i++) await tick();
  assert.ok(result); assert.deepEqual(new Uint8Array(await result.blob.arrayBuffer()), bytes);
  await tick(); assert.equal(a.tx, null); assert.equal(b.rx, null);
});

test('zero-byte file and transfers in both directions', async t => {
  const received = [];
  const {a, b} = pair(t, {received: (name, blob) => received.push([name, blob.size])}, {received: (name, blob) => received.push([name, blob.size])});
  a.offer(file('', 'empty.txt')); b.offer(file('hello', 'hello.txt'));
  await tick(); a.accept(); b.accept();
  for (let i = 0; i < 30 && received.length < 2; i++) await tick();
  assert.deepEqual(received.sort(), [['empty.txt', 0], ['hello.txt', 5]]);
});

test('rejection, cancellation and subsequent transfer remain usable', async t => {
  const {a, b} = pair(t);
  a.offer(file('test')); await tick(); b.reject(); await tick();
  assert.equal(a.tx, null); assert.equal(b.rx, null);
  a.offer(file('test')); await tick(); a.cancel('tx'); await tick();
  assert.equal(a.tx, null); assert.equal(b.rx, null);
  a.offer(file('next')); await tick(); assert.equal(b.rx.size, 4);
});

test('in-flight canceled chunks cannot corrupt a new incoming file', async t => {
  const {a, b} = pair(t);
  a.offer(file('old')); await tick(); const oldId = a.tx.id;
  b.reject(); await tick(); a.offer(file('new')); await tick(); b.accept();
  const frame = new Uint8Array(39); frame.set(new TextEncoder().encode(oldId)); frame.set([1, 2, 3], 36);
  b.receive(frame.buffer); assert.equal(b.rx.received, 0);
  await tick();
});

test('size limits and unsolicited binary data', async t => {
  const {a, b} = pair(t);
  assert.throws(() => a.offer({name: 'large', size: LSNFileTransfer.LIMIT + 1}), /100 MiB/);
  assert.throws(() => b.receive(new ArrayBuffer(LSNFileTransfer.CHUNK + 37)), /inválido/);
  a.offer(file('test')); await tick();
  const frame = new Uint8Array(37); frame.set(new TextEncoder().encode(b.rx.id));
  assert.throws(() => b.receive(frame.buffer), /inválido/); // not accepted
});

test('incomplete files are never offered for saving', async t => {
  let saved = false;
  const {a, b} = pair(t, {}, {received: () => { saved = true; }});
  a.offer(file('test')); await tick();
  b.rx.accepted = true;
  assert.throws(() => b.receive(JSON.stringify({type: 'file-end', id: b.rx.id})), /incompleto/);
  assert.equal(saved, false);
});

test('channel closure releases pending buffers', async t => {
  const {a, b, right} = pair(t);
  a.offer(file('test')); await tick(); right.close();
  assert.equal(b.rx, null); assert.equal(b.closed, true);
});
