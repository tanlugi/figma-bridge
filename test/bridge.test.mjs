// The server: MCP over its handler, the hub with a stand-in for the plugin, and two bridges sharing one port.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { TOOLS, callTool, createBridge, createMcp, toContent } from '../server/bridge.mjs';

const KEY = 'test-key-0123456789abcdefghij';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the plugin's window does: asks for the next command, answers it, asks again. */
function fakePlugin(port, answer, { file = 'Design System', key = KEY } = {}) {
  const client = `fake-${Math.random().toString(36).slice(2)}`;
  const seen = [];
  let on = true;
  const send = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-bridge-key': key }, body: JSON.stringify({ client, file, page: 'Page 1', ...body }) });
  const loop = (async () => {
    while (on) {
      try {
        const response = await send('/poll', {});
        if (response.status !== 200) {
          if (response.status === 401) await sleep(50);
          continue;
        }
        const command = await response.json();
        seen.push(command.command);
        let result;
        try {
          result = { ok: true, result: await answer(command) };
        } catch (error) {
          result = { ok: false, error: error.message };
        }
        await send('/result', { id: command.id, ...result });
      } catch {
        await sleep(30);
      }
    }
  })();
  return {
    seen,
    async stop() {
      on = false;
      await Promise.race([loop, sleep(200)]);
    },
  };
}

test('MCP: initialize, the list of tools, and what asks for no answer', async () => {
  const handle = createMcp({ call: async () => ({ text: 'ok' }) });
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.match(init.result.instructions, /no limit of calls/);
  // A version it does not know: it answers with its latest.
  assert.equal((await handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).result.protocolVersion, '2025-06-18');
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const list = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((tool) => tool.name), ['figma_status', 'figma_tree', 'figma_find', 'figma_screenshot', 'figma_audit', 'figma_run', 'figma_place_image', 'figma_show']);
  for (const tool of list.result.tools) assert.deepEqual(Object.keys(tool).sort(), ['description', 'inputSchema', 'name']);
  assert.equal((await handle({ jsonrpc: '2.0', id: 4, method: 'nope' })).error.code, -32601);
  assert.deepEqual((await handle({ jsonrpc: '2.0', id: 5, method: 'ping' })).result, {});
});

test('a tool call reaches the plugin with its arguments, and the answer comes back as text and pictures', async () => {
  const bridge = createBridge({ port: 0, key: KEY, pluginWaitMs: 2_000 });
  await bridge.start();
  const got = [];
  const plugin = fakePlugin(bridge.port(), async (command) => {
    got.push(command);
    if (command.command === 'screenshot') return { images: [{ id: '1:2', name: 'Index', width: 800, height: 450, mime: 'image/png', data: 'AAAA' }], errors: ['9:9: No node with the id 9:9 in this file.'] };
    return { text: 'Figma Bridge is running in the file "Design System".' };
  });
  try {
    const handle = createMcp(bridge);
    const status = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'figma_status', arguments: {} } });
    assert.deepEqual(status.result, { content: [{ type: 'text', text: 'Figma Bridge is running in the file "Design System".' }] });
    const shots = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'figma_screenshot', arguments: { nodes: ['1:2', '9:9'], maxSize: 800 } } });
    assert.deepEqual(got[1].params, { nodes: ['1:2', '9:9'], maxSize: 800 });
    assert.deepEqual(shots.result.content, [
      { type: 'text', text: '9:9: No node with the id 9:9 in this file.' },
      { type: 'text', text: '[image 1] Index (1:2) 800×450 px' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
    ]);
    assert.deepEqual(plugin.seen, ['status', 'screenshot']);
  } finally {
    await plugin.stop();
    await bridge.close();
  }
});

test('what the plugin refuses comes back as an error of the tool, and an unknown tool is one too', async () => {
  const bridge = createBridge({ port: 0, key: KEY, pluginWaitMs: 2_000 });
  await bridge.start();
  const plugin = fakePlugin(bridge.port(), async () => {
    throw new Error('No node with the id 7:7 in this file.');
  });
  try {
    assert.deepEqual(await callTool(bridge, 'figma_tree', { node: '7:7' }), { content: [{ type: 'text', text: 'No node with the id 7:7 in this file.' }], isError: true });
    assert.equal((await callTool(bridge, 'figma_nope', {})).isError, true);
  } finally {
    await plugin.stop();
    await bridge.close();
  }
});

test('with no plugin running the tool says so, in words the agent can pass on', async () => {
  const bridge = createBridge({ port: 0, key: KEY, pluginWaitMs: 150 });
  await bridge.start();
  try {
    const answer = await callTool(bridge, 'figma_status', {});
    assert.equal(answer.isError, true);
    assert.match(answer.content[0].text, /plugin is not running/);
    assert.match(answer.content[0].text, /Plugins > Development > Figma Bridge/);
  } finally {
    await bridge.close();
  }
});

test('nothing gets in without the key', async () => {
  const bridge = createBridge({ port: 0, key: KEY, pluginWaitMs: 150 });
  await bridge.start();
  try {
    const base = `http://127.0.0.1:${bridge.port()}`;
    assert.equal((await fetch(`${base}/status`)).status, 401);
    assert.equal((await fetch(`${base}/call`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-bridge-key': 'wrong' }, body: '{"command":"run","params":{"code":"figma.closePlugin()"}}' })).status, 401);
    assert.equal((await fetch(`${base}/status`, { headers: { 'x-bridge-key': KEY } })).status, 200);
    // The plugin's window asks first whether it may call (its origin is "null"): that needs no key and tells nothing.
    const preflight = await fetch(`${base}/poll`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-headers'), 'content-type, x-bridge-key');
  } finally {
    await bridge.close();
  }
});

test('a second bridge sends its calls through the first, and takes its place when it leaves', async () => {
  const first = createBridge({ port: 0, key: KEY, pluginWaitMs: 2_000 });
  await first.start();
  const port = first.port();
  const second = createBridge({ port, key: KEY, pluginWaitMs: 2_000 });
  assert.equal(await second.start(), false);
  const plugin = fakePlugin(port, async (command) => ({ text: `ran ${command.command} ${JSON.stringify(command.params)}` }));
  try {
    assert.deepEqual(await second.call('tree', { node: 'page' }), { text: 'ran tree {"node":"page"}' });
    assert.equal(second.isHub(), false);
    assert.deepEqual((await second.status()).plugins.map((entry) => entry.file), ['Design System']);
    // The agent that held the port ends: the next call of the other one takes the port, and the plugin finds it again.
    await first.close();
    assert.deepEqual(await second.call('find', { query: 'Index' }), { text: 'ran find {"query":"Index"}' });
    assert.equal(second.isHub(), true);
  } finally {
    await plugin.stop();
    await second.close();
  }
});

test('with the plugin open in two files, a call names the file; without a name the last one to open gets it', async () => {
  const bridge = createBridge({ port: 0, key: KEY, pluginWaitMs: 2_000 });
  await bridge.start();
  const system = fakePlugin(bridge.port(), async () => ({ text: 'from Design System' }), { file: 'Design System' });
  await sleep(60);
  const game = fakePlugin(bridge.port(), async () => ({ text: 'from Game UI' }), { file: 'Game UI' });
  await sleep(60);
  try {
    assert.deepEqual(await bridge.call('status', {}, { file: 'design' }), { text: 'from Design System' });
    assert.deepEqual(await bridge.call('status', {}, { file: 'game' }), { text: 'from Game UI' });
    assert.deepEqual(await bridge.call('status', {}), { text: 'from Game UI' });
    await assert.rejects(bridge.call('status', {}, { file: 'nope' }), /No open file with the plugin running matches "nope"/);
  } finally {
    await system.stop();
    await game.stop();
    await bridge.close();
  }
});

test('a command that takes too long ends with a timeout the agent can read', async () => {
  const bridge = createBridge({ port: 0, key: KEY, pluginWaitMs: 2_000 });
  await bridge.start();
  const plugin = fakePlugin(bridge.port(), async () => {
    await sleep(400);
    return { text: 'late' };
  });
  try {
    await assert.rejects(bridge.call('run', { code: 'x' }, { timeoutMs: 100 }), /did not answer "run" in 0 s/);
    // The plugin is still at it; once it is done, the next call goes through.
    await sleep(450);
    assert.deepEqual(await bridge.call('status', {}), { text: 'late' });
  } finally {
    await plugin.stop();
    await bridge.close();
  }
});

test('a plugin quiet in the middle of a long command is kept for the longer wait, and dropped after it', async () => {
  // Figma in the background slows the window's timers down, so its beats may not come. Short times stand for the real ones.
  const bridge = createBridge({ port: 0, key: KEY, pluginWaitMs: 2_000, goneMs: 100, busyGoneMs: 1_000, sweepMs: 20 });
  await bridge.start();
  const plugin = fakePlugin(bridge.port(), async (command) => {
    await sleep(command.params.ms);
    return { text: `slept ${command.params.ms}` };
  });
  try {
    // Five times longer than an idle plugin may be quiet, and not one beat: it is still there when it answers.
    const long = bridge.call('run', { ms: 500 });
    await sleep(250);
    assert.deepEqual((await bridge.status()).plugins.map((entry) => [entry.file, entry.busy]), [['Design System', true]]);
    assert.deepEqual(await long, { text: 'slept 500' });
    // Quiet for longer than that: the agent hears that it stopped answering, not that it was closed.
    await assert.rejects(bridge.call('run', { ms: 1_600 }), /stopped answering in the middle of a command/);
  } finally {
    await plugin.stop();
    await bridge.close();
  }
});

test('a window that says it closed is dropped at once, even in the middle of a command, and only with the key', async () => {
  const bridge = createBridge({ port: 0, key: KEY, pluginWaitMs: 2_000 });
  await bridge.start();
  const base = `http://127.0.0.1:${bridge.port()}`;
  const client = 'window-1';
  const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-bridge-key': KEY }, body: JSON.stringify({ client, file: 'Design System', page: 'Page 1', ...body }) });
  // As the window sends it: a beacon of plain text, with no header of its own and the key in the body.
  const bye = (body) => fetch(`${base}/bye`, { method: 'POST', headers: { 'content-type': 'text/plain;charset=UTF-8' }, body: JSON.stringify(body) });
  try {
    const poll = post('/poll', {});
    // Its failure may come before the assertion below is waiting for it.
    const running = bridge.call('run', { code: 'a long loop' });
    running.catch(() => {});
    assert.equal((await (await poll).json()).command, 'run');
    assert.equal((await bye({ client, key: 'wrong' })).status, 401);
    assert.equal((await bye({ client })).status, 401);
    assert.deepEqual((await bridge.status()).plugins.map((entry) => entry.file), ['Design System']);
    // The plugin would otherwise be kept for 40 s, and for minutes while it works.
    const started = Date.now();
    assert.equal((await bye({ client, key: KEY })).status, 200);
    await assert.rejects(running, /The plugin was closed\./);
    assert.ok(Date.now() - started < 1_000);
    assert.deepEqual((await bridge.status()).plugins, []);
    // A beat already on its way does not bring it back; a window that is still there starts over with a new id.
    assert.equal((await post('/beat', {})).status, 410);
    assert.deepEqual((await bridge.status()).plugins, []);
    assert.equal((await bye({ client, key: KEY })).status, 200);
  } finally {
    await bridge.close();
  }
});

test('the answer of a script: its value, its log lines and its pictures', () => {
  assert.deepEqual(toContent({ value: { created: ['1:9'] }, logs: ['one', 'two'], images: [{ id: '1:9', name: 'Card', width: 10, height: 20, mime: 'image/png', data: 'QQ==' }] }), [
    { type: 'text', text: '{\n  "created": [\n    "1:9"\n  ]\n}\n\nlog:\none\ntwo' },
    { type: 'text', text: '[image 1] Card (1:9) 10×20 px' },
    { type: 'image', data: 'QQ==', mimeType: 'image/png' },
  ]);
  assert.deepEqual(toContent({ value: null, logs: [], images: [] }), [{ type: 'text', text: 'null' }]);
  assert.deepEqual(toContent({}), [{ type: 'text', text: 'Done.' }]);
});

test('pictures are written as files inside the folder the agent works in, and nowhere else', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'figma-bridge-'));
  const bridge = createBridge({ port: 0, key: KEY, pluginWaitMs: 2_000 });
  await bridge.start();
  const got = [];
  const plugin = fakePlugin(bridge.port(), async (command) => {
    got.push(command.params);
    const mime = command.params.format === 'svg' ? 'image/svg+xml' : 'image/png';
    const data = Buffer.from(command.params.format === 'svg' ? '<svg/>' : 'PNG!').toString('base64');
    return {
      images: [
        { id: '12:34', name: 'Card · Large · Mobile', width: 1280, height: 720, mime, data },
        // Two layers of the same name: the id tells the files apart.
        { id: 'I12:40;7:9', name: 'Card · Large · Mobile', width: 64, height: 32, mime, data },
      ],
      errors: [],
    };
  });
  try {
    const saved = await callTool(bridge, 'figma_screenshot', { nodes: ['12:34', 'I12:40;7:9'], saveTo: 'review/before', maxSize: 1280 }, { cwd });
    const first = join(cwd, 'review', 'before', 'Card-Large-Mobile-12-34.png');
    const second = join(cwd, 'review', 'before', 'Card-Large-Mobile-I12-40-7-9.png');
    assert.equal(saved.content[0].text, `Saved:\n${first} (1280×720 px)\n${second} (64×32 px)`);
    assert.equal(readFileSync(first, 'utf8'), 'PNG!');
    assert.equal(readFileSync(second, 'utf8'), 'PNG!');
    // The pictures come back too, so the agent sees what it saved; where to save is not the plugin's business.
    assert.deepEqual(saved.content.map((part) => part.type), ['text', 'text', 'image', 'text', 'image']);
    assert.deepEqual(got[0], { nodes: ['12:34', 'I12:40;7:9'], maxSize: 1280 });
    const quiet = await callTool(bridge, 'figma_screenshot', { nodes: ['12:34'], saveTo: 'review/after', inline: false }, { cwd });
    assert.deepEqual(quiet.content.map((part) => part.type), ['text']);
    // A vector goes to a file only.
    const vector = await callTool(bridge, 'figma_screenshot', { nodes: ['12:34'], format: 'svg', saveTo: 'icons' }, { cwd });
    assert.deepEqual(vector.content.map((part) => part.type), ['text']);
    assert.equal(readFileSync(join(cwd, 'icons', 'Card-Large-Mobile-12-34.svg'), 'utf8'), '<svg/>');
    const calls = got.length;
    const noFolder = await callTool(bridge, 'figma_screenshot', { nodes: ['12:34'], format: 'svg' }, { cwd });
    assert.equal(noFolder.isError, true);
    assert.match(noFolder.content[0].text, /give saveTo/);
    // Outside the agent's folder: refused before Figma is asked for anything.
    for (const saveTo of ['../elsewhere', join(tmpdir(), 'figma-bridge-other')]) {
      const refused = await callTool(bridge, 'figma_screenshot', { nodes: ['12:34'], saveTo }, { cwd });
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /saveTo must be a folder inside the one this agent works in/);
    }
    assert.equal(existsSync(join(cwd, '..', 'elsewhere')), false);
    assert.equal(got.length, calls);
  } finally {
    await plugin.stop();
    await bridge.close();
  }
});

test('a picture of this computer goes to the plugin as data, and only a picture does', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'figma-bridge-'));
  writeFileSync(join(cwd, 'icon.png'), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(cwd, 'notes.txt'), 'not a picture');
  const bridge = createBridge({ port: 0, key: KEY, pluginWaitMs: 2_000 });
  await bridge.start();
  const got = [];
  const plugin = fakePlugin(bridge.port(), async (command) => {
    got.push(command);
    return { text: 'The picture "icon.png" (64x64 px) is now the fill of "Character" (1:2).' };
  });
  try {
    const placed = await callTool(bridge, 'figma_place_image', { path: 'icon.png', fillOf: '1:2', scaleMode: 'FIT' }, { cwd });
    assert.deepEqual(placed, { content: [{ type: 'text', text: 'The picture "icon.png" (64x64 px) is now the fill of "Character" (1:2).' }] });
    assert.equal(got[0].command, 'place_image');
    assert.deepEqual(got[0].params, { fillOf: '1:2', scaleMode: 'FIT', fileName: 'icon.png', data: 'iVBORw==' });
    const text = await callTool(bridge, 'figma_place_image', { path: 'notes.txt' }, { cwd });
    assert.deepEqual(text, { content: [{ type: 'text', text: 'The picture must be a PNG, JPG or GIF file.' }], isError: true });
    const missing = await callTool(bridge, 'figma_place_image', { path: 'nope.png' }, { cwd });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /^No file at .*nope\.png\.$/);
    assert.equal(got.length, 1);
  } finally {
    await plugin.stop();
    await bridge.close();
  }
});

test('every tool has a schema that refuses what it does not know', () => {
  for (const tool of TOOLS) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(tool.description.length > 40, tool.name);
  }
});
