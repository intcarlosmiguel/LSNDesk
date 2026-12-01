'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
function harness() {
  const elements = new Map(), sent = [];
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      id, hidden: false, checked: true, disabled: false, value: '', files: [], attrs: {},
      classList: {values: new Set(), toggle(name, enabled) { if (enabled) this.values.add(name); else this.values.delete(name); }, contains(name) { return this.values.has(name); }},
      setAttribute(name, value) { this.attrs[name] = value; },
      removeAttribute(name) { delete this.attrs[name]; },
      setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
      showModal() { this.open = true; }, close() { this.open = false; },
      addEventListener() {},
      getBoundingClientRect: () => ({left: 0, top: 0, width: 1000, height: 1000}),
      videoWidth: 1920, videoHeight: 1080,
      focus() { context.document.activeElement = this; },
      blur() { context.document.activeElement = null; this.onblur?.(); },
      setPointerCapture() {}, hasPointerCapture: () => false,
    });
    return elements.get(id);
  };
  const context = vm.createContext({
    document: {getElementById: element, activeElement: null, hidden: false, addEventListener() {}},
    window: {addEventListener() {}}, WebSocket: {OPEN: 1},
    performance: {now: () => 100}, setInterval() {},
  });
  vm.runInContext(fs.readFileSync('lsndesk/static/app.js', 'utf8'), context);
  context.record = value => sent.push(JSON.parse(value));
  vm.runInContext("role = 'guest'; controlAllowed = true; peer = {connectionState: 'connected'}; socket = {readyState: 1, send: record};", context);
  return {context, sent, element, video: element('screen'), run: code => vm.runInContext(code, context)};
}

test('letterboxed video maps clicks to the real remote image, ignores black bars', () => {
  const {video, sent} = harness();
  const event = (x, y) => ({clientX: x, clientY: y, button: 0, pointerId: 1, preventDefault() {}});
  video.onpointerdown(event(500, 50)); assert.equal(sent.length, 0);
  video.onpointerdown(event(500, 500));
  assert.deepEqual(sent.map(m => m.payload), [{kind: 'move', x: .5, y: .5}, {kind: 'button', button: 0, down: true}]);
});

test('focus loss and Escape release held remote inputs', () => {
  const {video, sent, run} = harness();
  run("localControl = true");
  video.onkeydown({code: 'ControlLeft', repeat: false, preventDefault() {}});
  video.onblur();
  assert.deepEqual(sent.map(m => m.payload), [{kind: 'key', code: 'ControlLeft', down: true}, {kind: 'release'}]);
  run("localControl = true");
  video.onkeydown({code: 'Escape', preventDefault() {}});
  assert.deepEqual(sent.at(-1).payload, {kind: 'release'});
  assert.equal(sent.some(m => m.payload.code === 'Escape'), false);
});

test('revoked or disconnected control never injects clicks or keys', () => {
  const {video, sent, run} = harness();
  run("localControl = true; controlAllowed = false");
  video.onkeydown({code: 'KeyA', repeat: false, preventDefault() {}});
  assert.equal(sent.length, 0);
  run("controlAllowed = true; peer.connectionState = 'failed'");
  video.onkeydown({code: 'KeyA', repeat: false, preventDefault() {}});
  assert.equal(sent.length, 0);
  video.onblur(); assert.equal(sent.at(-1).payload.kind, 'release');
});


test('pasted access codes are grouped and invalid submissions stay next to the field', () => {
  const {element} = harness();
  const field = element('remote'); field.value = 'ab12—cd34 ef56'; field.selectionStart = field.value.length;
  field.oninput(); assert.equal(field.value, 'AB12 CD34 EF56');
  field.value = 'ABC'; let prevented = false;
  element('connect').disabled = false;
  element('connect-form').onsubmit({preventDefault() { prevented = true; }});
  assert.equal(prevented, true); assert.equal(field.attrs['aria-invalid'], 'true');
  assert.equal(element('remote-error').hidden, false);
  assert.match(element('remote-error').textContent, /12 caracteres/);
});

test('opening files releases input without revoking the host authorization', () => {
  const {video, sent, run, element} = harness();
  video.onpointerdown({clientX:500,clientY:500,button:0,pointerId:1,preventDefault() {}});
  assert.equal(video.classList.contains('input-active'), true);
  run('showFiles(true, false)');
  assert.deepEqual(sent.at(-1).payload, {kind:'release'});
  assert.equal(video.classList.contains('input-active'), false);
  assert.equal(run('controlAllowed'), true);
  assert.equal(element('files-panel').hidden, false);
  assert.equal(element('toggle-files').attrs['aria-expanded'], 'true');
});

test('waiting screens hide the empty media player from keyboard and screen readers', () => {
  const {video, run} = harness();
  run("pending('Aguardando autorização', 'Espere pela aprovação.')");
  assert.equal(video.attrs['aria-hidden'], 'true'); assert.equal(video.tabIndex, -1);
  run('finishPending()');
  assert.equal(video.attrs['aria-hidden'], undefined); assert.equal(video.tabIndex, 0);
});

test('denied control requests return to viewing with actionable feedback', async () => {
  const {run, element} = harness();
  run('agentReady = true; controlAllowed = false; controlRequestPending = true;');
  await run("handle({type:'control-rejected'})");
  assert.equal(run('controlRequestPending'), false);
  assert.equal(run('controlAllowed'), false);
  assert.equal(element('request-control').disabled, false);
  assert.match(element('notice').textContent, /Controle não autorizado/);
});
