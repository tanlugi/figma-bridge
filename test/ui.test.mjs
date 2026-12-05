// The plugin's window, run here with stand-ins for the browser: the beats while a command runs, and the goodbye.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const HTML = readFileSync(new URL('../plugin/ui.html', import.meta.url), 'utf8');
const WORKER = HTML.match(/<script id="beater" type="text\/worker">([\s\S]*?)<\/script>/)[1];
const WINDOW = HTML.match(/<script>([\s\S]*?)<\/script>/)[1];
const BASE = 'http://localhost:47821';

/** What the window built, as plain values: its objects come from another realm. */
const plain = (value) => JSON.parse(JSON.stringify(value));

async function until(check, ms = 3_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Waited too long.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** The window's script with a stand-in for each thing of the browser it uses. Every poll waits until the test answers it. */
function openWindow({ worker = true, beacon = true } = {}) {
  const elements = new Map();
  const requests = [];
  const polls = [];
  const toFigma = [];
  const workers = [];
  const intervals = [];
  const beacons = [];
  const listeners = {};
  let open = true;
  class Worker {
    constructor(url) {
      this.url = url;
      this.sent = [];
      workers.push(this);
    }
    postMessage(message) {
      this.sent.push(message);
    }
  }
  const context = {
    document: {
      getElementById: (id) => {
        if (!elements.has(id)) elements.set(id, { textContent: id === 'beater' ? WORKER : '', className: '', hidden: false, value: '', onclick: null });
        return elements.get(id);
      },
    },
    navigator: { language: 'en-US', ...(beacon ? { sendBeacon: (url, body) => beacons.push({ url, body }) > 0 } : {}) },
    fetch: (url, init = {}) => {
      const path = url.slice(BASE.length);
      requests.push({ path, body: init.body, headers: init.headers ?? {}, keepalive: init.keepalive });
      if (path === '/poll') return new Promise((resolve) => polls.push(resolve));
      return Promise.resolve({ status: 200, ok: true, json: async () => ({}) });
    },
    Blob,
    URL: { createObjectURL: () => 'blob:null/beater' },
    ...(worker ? { Worker } : {}),
    parent: { postMessage: (message) => toFigma.push(message.pluginMessage) },
    addEventListener: (type, listener) => (listeners[type] ??= []).push(listener),
    // Once the test is done, the window's sleeps never end: nothing is left running.
    setTimeout: (fn, ms) => (open ? setTimeout(fn, ms) : undefined),
    setInterval: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      intervals.push(entry);
      return entry;
    },
    clearInterval: (entry) => {
      if (entry) entry.cleared = true;
    },
  };
  vm.createContext(context);
  vm.runInContext(WINDOW, context);
  const fromFigma = (message) => context.onmessage({ data: { pluginMessage: message } });
  return {
    context,
    requests,
    polls,
    toFigma,
    workers,
    intervals,
    beacons,
    fromFigma,
    fire: (type) => (listeners[type] ?? []).forEach((listener) => listener({})),
    /** Gives the window its key and file, and hands it one command. */
    async start(command = { id: 'job-1', command: 'run', params: { code: 'x' } }) {
      fromFigma({ type: 'info', file: 'Design System', page: 'Page 1' });
      fromFigma({ type: 'settings', key: 'the-key' });
      await until(() => polls.length === 1);
      polls[0]({ status: 200, json: async () => command });
      await until(() => toFigma.some((message) => message.type === 'command'));
    },
    windowBeats: () => intervals.filter((entry) => entry.ms === 5000 && !entry.cleared),
    close() {
      open = false;
    },
  };
}

test('while a command runs, the worker beats; when Figma answers it stops; closing says goodbye once', async () => {
  const window = openWindow();
  try {
    assert.equal(window.toFigma[0].type, 'ready');
    assert.equal(window.workers.length, 1);
    await window.start();
    const [worker] = window.workers;
    const client = window.context.client;
    assert.deepEqual(plain(worker.sent), [{ url: `${BASE}/beat`, key: 'the-key', body: JSON.stringify({ client, file: 'Design System', page: 'Page 1' }), every: 5000 }]);
    // The window's own timers would slow down with Figma in the background: they are not what beats.
    assert.equal(window.windowBeats().length, 0);
    window.fromFigma({ type: 'result', id: 'job-1', ok: true, result: { value: 1 } });
    await until(() => window.polls.length === 2);
    assert.equal(worker.sent.at(-1), null);
    const result = window.requests.find((request) => request.path === '/result');
    assert.equal(JSON.parse(result.body).id, 'job-1');
    // Closed or reloaded: one beacon, the key in its body.
    window.fire('pagehide');
    window.fire('unload');
    assert.deepEqual(plain(window.beacons), [{ url: `${BASE}/bye`, body: JSON.stringify({ client, key: 'the-key' }) }]);
  } finally {
    window.close();
  }
});

test('with no worker, or one that cannot reach the server, the window beats with its own timers', async () => {
  const bare = openWindow({ worker: false });
  try {
    assert.equal(bare.workers.length, 0);
    await bare.start();
    assert.equal(bare.windowBeats().length, 1);
    bare.windowBeats()[0].fn();
    const beat = bare.requests.find((request) => request.path === '/beat');
    assert.equal(beat.headers['x-bridge-key'], 'the-key');
    assert.equal(JSON.parse(beat.body).client, bare.context.client);
    bare.fromFigma({ type: 'result', id: 'job-1', ok: true, result: {} });
    await until(() => bare.polls.length === 2);
    assert.equal(bare.windowBeats().length, 0);
  } finally {
    bare.close();
  }
  const cut = openWindow();
  try {
    await cut.start();
    assert.equal(cut.windowBeats().length, 0);
    cut.workers[0].onmessage({ data: 'missed' });
    cut.workers[0].onmessage({ data: 'missed' });
    assert.equal(cut.windowBeats().length, 1);
    cut.fromFigma({ type: 'result', id: 'job-1', ok: true, result: {} });
    await until(() => cut.polls.length === 2);
    assert.equal(cut.windowBeats().length, 0);
    // A beat lost after the command ended starts nothing.
    cut.workers[0].onmessage({ data: 'missed' });
    assert.equal(cut.windowBeats().length, 0);
  } finally {
    cut.close();
  }
});

test('with no beacon the goodbye goes as a fetch that outlives the window; with no key there is none', async () => {
  const window = openWindow({ beacon: false });
  try {
    await window.start();
    window.fire('pagehide');
    const bye = window.requests.filter((request) => request.path === '/bye');
    assert.equal(bye.length, 1);
    assert.equal(bye[0].keepalive, true);
    assert.deepEqual(JSON.parse(bye[0].body), { client: window.context.client, key: 'the-key' });
  } finally {
    window.close();
  }
  const nokey = openWindow();
  try {
    nokey.fromFigma({ type: 'settings', key: '' });
    nokey.fire('pagehide');
    assert.deepEqual(nokey.beacons, []);
  } finally {
    nokey.close();
  }
});

test('a window the server was told had closed starts over with a new id', async () => {
  const window = openWindow();
  try {
    window.fromFigma({ type: 'settings', key: 'the-key' });
    await until(() => window.polls.length === 1);
    const first = JSON.parse(window.requests[0].body).client;
    window.polls[0]({ status: 410, json: async () => ({}) });
    await until(() => window.polls.length === 2);
    const second = JSON.parse(window.requests.filter((request) => request.path === '/poll')[1].body).client;
    assert.notEqual(second, first);
    assert.equal(window.context.client, second);
  } finally {
    window.close();
  }
});

test('the worker beats at the pace it is given until told to stop, and says when a beat did not get through', async () => {
  const intervals = [];
  const requests = [];
  const said = [];
  let reachable = true;
  const context = {
    setInterval: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      intervals.push(entry);
      return entry;
    },
    clearInterval: (entry) => {
      if (entry) entry.cleared = true;
    },
    fetch: (url, init) => {
      requests.push({ url, init });
      return reachable ? Promise.resolve({ ok: true }) : Promise.reject(new Error('offline'));
    },
    postMessage: (message) => said.push(message),
  };
  vm.createContext(context);
  vm.runInContext(WORKER, context);
  context.onmessage({ data: { url: `${BASE}/beat`, key: 'the-key', body: '{"client":"c"}', every: 5000 } });
  assert.deepEqual(intervals.map((entry) => entry.ms), [5000]);
  intervals[0].fn();
  assert.deepEqual(plain(requests), [{ url: `${BASE}/beat`, init: { method: 'POST', headers: { 'content-type': 'application/json', 'x-bridge-key': 'the-key' }, body: '{"client":"c"}' } }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(said, []);
  reachable = false;
  intervals[0].fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(said, ['missed']);
  context.onmessage({ data: null });
  assert.equal(intervals[0].cleared, true);
  assert.equal(intervals.length, 1);
});
