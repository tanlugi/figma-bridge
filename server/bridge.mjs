#!/usr/bin/env node
// Figma Bridge: an MCP server (stdio) that reads and edits the Figma file open in the user's Figma app,
// through the Figma Bridge plugin running in that file. No dependencies: Node's own modules only.
//
// How the pieces talk:
//   agent  --MCP over stdio-->  bridge.mjs  --HTTP on 127.0.0.1-->  hub  <--long poll--  plugin (ui.html -> code.js)
//
// Every agent starts its own bridge.mjs. The first one to take the port is the hub the plugin talks to; the others
// send their calls through it, and one of them takes its place when it leaves. Everything needs the key kept in the
// user's profile, so a web page that reaches localhost cannot drive the user's Figma.

import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

export const VERSION = '0.1.0';
export const DEFAULT_PORT = 47821;
/** How long a poll of the plugin stays open with nothing to do. */
const POLL_MS = 25_000;
/** A plugin that neither polls nor beats for this long is gone. */
const GONE_MS = 40_000;
/**
 * The same, while it works on a command. Its window beats from a worker, which keeps its pace with Figma in the
 * background; when it has to beat with its own timers, Figma in the background slows those down to one a minute.
 * A window that really closes says so (/bye), so this long wait is only for a Figma that stops answering.
 */
const BUSY_GONE_MS = 180_000;
const MAX_BODY = 96 * 1024 * 1024;
/** The body of a /bye: a client id and the key. */
const MAX_BYE = 4 * 1024;
/** How many closed windows the hub remembers, so a beat that arrives after the window said goodbye cannot bring it back. */
const MAX_CLOSED = 256;
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export class BridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const NO_PLUGIN =
  'The Figma Bridge plugin is not running. Ask the user to open the file in the Figma desktop app and run Plugins > Development > Figma Bridge (its window must stay open).';

// ---------------------------------------------------------------------------------------------------------------------
// The key

export function keyPath() {
  const base = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'FigmaBridge') : join(homedir(), '.figma-bridge');
  return join(base, 'key');
}

/** The key of this user, made on the first run. It never leaves this computer. */
export function loadKey(path = keyPath()) {
  if (existsSync(path)) {
    const kept = readFileSync(path, 'utf8').trim();
    if (kept.length >= 24) return kept;
  }
  mkdirSync(dirname(path), { recursive: true });
  const key = randomBytes(24).toString('base64url');
  writeFileSync(path, `${key}\n`, { mode: 0o600 });
  return key;
}

// ---------------------------------------------------------------------------------------------------------------------
// The hub: what the plugin talks to

function send(res, status, body) {
  if (res.writableEnded) return;
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    // The plugin's window has no origin of its own ("null"); the key is what lets a caller in, not where it comes from.
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, x-bridge-key',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-private-network': 'true',
    'access-control-max-age': '600',
  });
  res.end(text);
}

function readJson(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new BridgeError('too_large', 'The message is too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new BridgeError('bad_json', 'The message is not JSON.'));
      }
    });
    req.on('error', reject);
  });
}

export function createHub({ key, pluginWaitMs = 12_000, goneMs = GONE_MS, busyGoneMs = BUSY_GONE_MS, sweepMs = 5_000, log = () => {} }) {
  /** client id -> { id, file, page, seenAt, waiting, pollTimer, queue, running, working } */
  const plugins = new Map();
  /** job id -> job */
  const jobs = new Map();
  /** Calls waiting for a plugin to show up. */
  const waiters = new Set();
  /** The client ids of the windows that said they closed. A window makes a new id each time it opens. */
  const closed = new Set();
  const servers = [];
  let sweep;

  const sameKey = (given) => {
    const a = Buffer.from(String(given ?? ''));
    const b = Buffer.from(key);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  // `working`: it took a command and has not answered or asked again. Its own job may have timed out here meanwhile;
  // Figma is still at it.
  const alive = (plugin, now = Date.now()) => Boolean(plugin.waiting) || now - plugin.seenAt < (plugin.working ? busyGoneMs : goneMs);

  function describe() {
    return [...plugins.values()].filter((plugin) => alive(plugin)).map((plugin) => ({ file: plugin.file, page: plugin.page, busy: plugin.working, queued: plugin.queue.length }));
  }

  /** The plugin a call goes to: the file asked for, else the only one, else the one that showed up last. */
  function pick(file) {
    const live = [...plugins.values()].filter((plugin) => alive(plugin));
    if (live.length === 0) return null;
    if (file) {
      const wanted = String(file).toLowerCase();
      const exact = live.find((plugin) => plugin.file.toLowerCase() === wanted) ?? live.find((plugin) => plugin.file.toLowerCase().includes(wanted));
      if (!exact) throw new BridgeError('no_such_file', `No open file with the plugin running matches "${file}". Running in: ${live.map((plugin) => `"${plugin.file}"`).join(', ')}.`);
      return exact;
    }
    return live.sort((a, b) => b.joinedAt - a.joinedAt)[0];
  }

  function waitPlugin(file) {
    const found = pick(file);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const waiter = {
        check() {
          let plugin;
          try {
            plugin = pick(file);
          } catch (error) {
            done();
            reject(error);
            return;
          }
          if (!plugin) return;
          done();
          resolve(plugin);
        },
      };
      const timer = setTimeout(() => {
        done();
        reject(new BridgeError('no_plugin', NO_PLUGIN));
      }, pluginWaitMs);
      const done = () => {
        clearTimeout(timer);
        waiters.delete(waiter);
      };
      waiters.add(waiter);
    });
  }

  /** Hands the next command to a plugin that waits for one. One at a time: the plugin answers before it asks again. */
  function pump(plugin) {
    if (!plugin.waiting || plugin.running || plugin.queue.length === 0) return;
    const job = plugin.queue.shift();
    plugin.running = job;
    plugin.working = true;
    const res = plugin.waiting;
    plugin.waiting = null;
    clearTimeout(plugin.pollTimer);
    send(res, 200, { id: job.id, command: job.command, params: job.params });
  }

  function finish(job, error, result) {
    if (!jobs.delete(job.id)) return;
    clearTimeout(job.timer);
    const plugin = job.plugin;
    if (plugin.running === job) plugin.running = null;
    const at = plugin.queue.indexOf(job);
    if (at >= 0) plugin.queue.splice(at, 1);
    if (error) job.reject(error);
    else job.resolve(result);
  }

  /** Runs one command in the plugin and gives what it answered. */
  async function call(command, params = {}, { file, timeoutMs = 120_000 } = {}) {
    const plugin = await waitPlugin(file);
    return new Promise((resolve, reject) => {
      const job = { id: randomUUID(), command, params, plugin, resolve, reject };
      job.timer = setTimeout(() => finish(job, new BridgeError('timeout', `Figma did not answer "${command}" in ${Math.round(timeoutMs / 1000)} s. It may still be working on it.`)), timeoutMs);
      jobs.set(job.id, job);
      plugin.queue.push(job);
      pump(plugin);
    });
  }

  function drop(plugin, why) {
    plugins.delete(plugin.id);
    clearTimeout(plugin.pollTimer);
    if (plugin.waiting) send(plugin.waiting, 204);
    for (const job of [plugin.running, ...plugin.queue]) if (job) finish(job, new BridgeError('plugin_closed', why));
  }

  function seen(body) {
    const id = String(body.client ?? '');
    if (!id) throw new BridgeError('bad_request', 'No client id.');
    if (closed.has(id)) throw new BridgeError('closed', 'This window said it closed: it must start over with a new client id.');
    let plugin = plugins.get(id);
    if (!plugin) {
      plugin = { id, file: '', page: '', seenAt: 0, joinedAt: Date.now(), waiting: null, pollTimer: undefined, queue: [], running: null, working: false };
      plugins.set(id, plugin);
      log(`plugin connected: ${String(body.file ?? '')}`);
    }
    plugin.seenAt = Date.now();
    if (typeof body.file === 'string') plugin.file = body.file;
    if (typeof body.page === 'string') plugin.page = body.page;
    return plugin;
  }

  /** The window is closing (the plugin was closed or reloaded): it is dropped now, not when its beats stop. */
  async function bye(req, res) {
    const body = (await readJson(req, MAX_BYE)) ?? {};
    // A beacon can carry no header of its own: its key comes in the body.
    if (!sameKey(req.headers['x-bridge-key']) && !sameKey(body.key)) return send(res, 401, { error: 'bad_key' });
    const id = String(body.client ?? '');
    if (!id) throw new BridgeError('bad_request', 'No client id.');
    closed.add(id);
    if (closed.size > MAX_CLOSED) closed.delete(closed.values().next().value);
    const plugin = plugins.get(id);
    if (plugin) {
      log(`plugin closed: ${plugin.file}`);
      drop(plugin, 'The plugin was closed.');
    }
    return send(res, 200, {});
  }

  async function handle(req, res) {
    try {
      if (req.method === 'OPTIONS') return send(res, 204);
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (req.method === 'POST' && path === '/bye') return await bye(req, res);
      if (!sameKey(req.headers['x-bridge-key'])) return send(res, 401, { error: 'bad_key' });
      if (req.method === 'GET' && path === '/status') return send(res, 200, { bridge: VERSION, plugins: describe() });
      if (req.method !== 'POST') return send(res, 404, { error: 'not_found' });
      const body = await readJson(req);
      if (path === '/poll') {
        const plugin = seen(body);
        plugin.working = false;
        // It asks again while a command was out: it lost it (the plugin was reloaded).
        if (plugin.running) finish(plugin.running, new BridgeError('plugin_closed', 'The plugin was restarted in the middle of the command.'));
        if (plugin.waiting) send(plugin.waiting, 204);
        plugin.waiting = res;
        clearTimeout(plugin.pollTimer);
        plugin.pollTimer = setTimeout(() => {
          if (plugin.waiting !== res) return;
          plugin.waiting = null;
          send(res, 204);
        }, POLL_MS);
        res.on('close', () => {
          if (plugin.waiting === res) plugin.waiting = null;
        });
        for (const waiter of [...waiters]) waiter.check();
        pump(plugin);
        return undefined;
      }
      if (path === '/beat') {
        seen(body);
        return send(res, 200, {});
      }
      if (path === '/result') {
        const plugin = seen(body);
        plugin.working = false;
        const job = jobs.get(String(body.id ?? ''));
        if (job && job.plugin === plugin) finish(job, body.ok ? null : new BridgeError('plugin_error', String(body.error ?? 'The plugin failed.')), body.result);
        return send(res, 200, {});
      }
      if (path === '/call') {
        try {
          const result = await call(String(body.command ?? ''), body.params ?? {}, { file: body.file, timeoutMs: body.timeoutMs });
          return send(res, 200, { ok: true, result });
        } catch (error) {
          return send(res, 200, { ok: false, code: error?.code ?? 'error', error: String(error?.message ?? error) });
        }
      }
      return send(res, 404, { error: 'not_found' });
    } catch (error) {
      const status = error?.code === 'too_large' ? 413 : error?.code === 'closed' ? 410 : 400;
      return send(res, status, { error: String(error?.message ?? error) });
    }
  }

  function listenOn(port, host) {
    return new Promise((resolve, reject) => {
      const server = createServer(handle);
      // A poll stays open for long: no timeout of the server's own cuts it.
      server.requestTimeout = 0;
      server.headersTimeout = 0;
      server.keepAliveTimeout = 0;
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        server.on('error', (error) => log(`server error: ${error.message}`));
        resolve(server);
      });
    });
  }

  /** Takes the port on this computer only. Rejects with EADDRINUSE when another hub has it. */
  async function listen(port) {
    const first = await listenOn(port, '127.0.0.1');
    servers.push(first);
    const taken = first.address().port;
    // "localhost" may mean ::1 in the plugin's window: the same hub answers there too, when the system has it.
    try {
      servers.push(await listenOn(taken, '::1'));
    } catch {
      /* no IPv6 loopback here */
    }
    sweep = setInterval(() => {
      const now = Date.now();
      for (const plugin of [...plugins.values()]) {
        if (alive(plugin, now)) continue;
        drop(plugin, plugin.working ? 'The plugin stopped answering in the middle of a command: it was closed, or Figma is stuck. That command may still finish there.' : 'The plugin was closed.');
      }
    }, sweepMs);
    sweep.unref();
    return taken;
  }

  async function close() {
    clearInterval(sweep);
    for (const plugin of [...plugins.values()]) drop(plugin, 'The bridge is closing.');
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections?.();
          }),
      ),
    );
  }

  return { call, listen, close, describe };
}

// ---------------------------------------------------------------------------------------------------------------------
// A bridge: the hub itself, or a caller of the hub another process holds

function post(port, key, path, body, method = 'POST') {
  return new Promise((resolve, reject) => {
    const data = method === 'POST' ? Buffer.from(JSON.stringify(body ?? {})) : null;
    const req = request(
      { host: '127.0.0.1', port, path, method, headers: { 'x-bridge-key': key, ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode === 401) return reject(new BridgeError('bad_key', `Port ${port} is held by a Figma Bridge with another key, or by another program.`));
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch {
            reject(new BridgeError('not_a_bridge', `Port ${port} is used by another program. Set FIGMA_BRIDGE_PORT (and the same port in the plugin's manifest.json) to another one.`));
          }
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createBridge({ port = DEFAULT_PORT, key, log = () => {}, ...timing }) {
  let hub = null;
  let taken = port;

  async function becomeHub() {
    if (hub) return true;
    const candidate = createHub({ key, log, ...timing });
    try {
      taken = await candidate.listen(port);
    } catch (error) {
      if (error?.code === 'EADDRINUSE') return false;
      throw error;
    }
    hub = candidate;
    log(`hub on 127.0.0.1:${taken}`);
    return true;
  }

  /** Runs one command in the plugin, through this process's hub or the one another process holds. */
  async function call(command, params = {}, options = {}) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (hub || (await becomeHub())) return hub.call(command, params, options);
      try {
        const answer = await post(port, key, '/call', { command, params, ...options });
        if (answer.ok) return answer.result;
        throw new BridgeError(answer.code ?? 'error', answer.error ?? 'The bridge failed.');
      } catch (error) {
        // The hub left before it took the call: nothing ran, so this process may take its place and try again.
        if (error?.code !== 'ECONNREFUSED') throw error;
        await sleep(150);
      }
    }
    throw new BridgeError('no_hub', 'Could not reach the Figma Bridge on this computer.');
  }

  async function status() {
    if (hub || (await becomeHub())) return { bridge: VERSION, plugins: hub.describe() };
    return post(port, key, '/status', null, 'GET');
  }

  return { call, status, start: becomeHub, close: async () => hub?.close(), port: () => taken, isHub: () => Boolean(hub) };
}

// ---------------------------------------------------------------------------------------------------------------------
// The tools

const FILE = { type: 'string', description: 'Only when the plugin runs in more than one open file: the name (or part of it) of the file to use.' };

export const TOOLS = [
  {
    name: 'figma_status',
    description: 'Says whether the Figma Bridge plugin is running, in which file, its pages, the current page and what is selected. Call it first.',
    inputSchema: { type: 'object', properties: { file: FILE }, additionalProperties: false },
    command: 'status',
  },
  {
    name: 'figma_tree',
    description:
      'The layers under a node as an indented list: id, type, name, position relative to that node, size, and what matters for layout (auto layout, clipping, absolute children, text and its size, fill). Use it instead of screenshots to know structure and exact numbers.',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string', description: 'A node id (like "12:34"), "page" for the current page, or "selection". Default: "page".' },
        depth: { type: 'integer', minimum: 1, maximum: 12, description: 'How many levels below the node. Default 3.' },
        maxLines: { type: 'integer', minimum: 10, maximum: 2000, description: 'Default 400.' },
        file: FILE,
      },
      additionalProperties: false,
    },
    command: 'tree',
  },
  {
    name: 'figma_find',
    description: 'Finds nodes by name (part of it, any case), optionally of one type. Searches the current page, a page by name or id, or "all" pages.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Part of the name. Empty with a type lists every node of that type.' },
        type: { type: 'string', description: 'A node type: FRAME, TEXT, INSTANCE, COMPONENT, SECTION, GROUP, RECTANGLE…' },
        page: { type: 'string', description: 'A page name or id, or "all". Default: the current page.' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Default 60.' },
        file: FILE,
      },
      additionalProperties: false,
    },
    command: 'find',
  },
  {
    name: 'figma_screenshot',
    description:
      'Pictures of up to 12 nodes in one call (frames, components, any layer), each scaled to fit maxSize. There is no limit of calls: look at what you build. With `saveTo` the pictures are also written as files in that folder (a before and after, art to take elsewhere), named after the node and its id.',
    inputSchema: {
      type: 'object',
      properties: {
        nodes: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 12, description: 'Node ids.' },
        scale: { type: 'number', minimum: 0.05, maximum: 4, description: 'Default 1 (lowered when the picture would pass maxSize).' },
        maxSize: { type: 'integer', minimum: 64, maximum: 4096, description: 'Longest side in pixels. Default 1600.' },
        format: { type: 'string', enum: ['png', 'jpg', 'svg'], description: 'Default png. svg only with saveTo.' },
        saveTo: { type: 'string', description: 'A folder inside the folder this agent works in (made if missing). The answer lists the files written.' },
        inline: { type: 'boolean', description: 'With saveTo: false writes the files without also returning the pictures. Default true.' },
        file: FILE,
      },
      required: ['nodes'],
      additionalProperties: false,
    },
    command: 'screenshot',
  },
  {
    name: 'figma_audit',
    description:
      'Measures a frame and lists layout problems with ids and pixels: texts over each other, controls that overlap, content cut by a clipping frame or outside the frame, text that overflows its box or wraps a short label, placeholder texts and dashed empty boxes, tiny text. Run it before and after layout work; it does not judge style.',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string', description: 'The frame to audit: a node id or "selection".' },
        screenshot: { type: 'boolean', description: 'Also return a picture of the frame. Default false.' },
        minFont: { type: 'number', description: 'Text smaller than this is reported. Default 10.' },
        file: FILE,
      },
      required: ['node'],
      additionalProperties: false,
    },
    command: 'audit',
  },
  {
    name: 'figma_run',
    description:
      'Runs JavaScript in the file with the Figma Plugin API (the `figma` global), like a plugin: read anything, create and edit nodes. The code is the body of an async function: use `await` and `return` a JSON value. Helpers: `await shot(node, scale?)` adds a picture of a node to the answer; `log(...)` adds lines. The document loads pages on demand: use `await figma.getNodeByIdAsync(id)`, `await page.loadAsync()` and `await figma.setCurrentPageAsync(page)`; load fonts with `await figma.loadFontAsync(fontName)` before changing text. Batch related edits in one call and return the ids you created or changed.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'The body of an async function.' },
        timeoutSeconds: { type: 'integer', minimum: 5, maximum: 900, description: 'Default 120.' },
        file: FILE,
      },
      required: ['code'],
      additionalProperties: false,
    },
    command: 'run',
  },
  {
    name: 'figma_place_image',
    description:
      'Brings a picture from this computer (PNG, JPG or GIF, up to 16 MB and 4096 px a side) into the file: as a new rectangle filled with it, or as the fill of a node that is already there (`fillOf`), for example real art in the place of a placeholder.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'The picture file. A relative path starts at the folder this agent works in.' },
        fillOf: { type: 'string', description: 'A node id: the picture becomes its fill and nothing new is created.' },
        parent: { type: 'string', description: 'For a new rectangle: the id of the frame, group, section or page to put it in. Default: the current page.' },
        x: { type: 'number', description: 'Position in the parent (ignored in auto layout).' },
        y: { type: 'number' },
        width: { type: 'number', description: 'Size of the new rectangle. With only one of width and height, the other keeps the proportion; with none, the size of the picture.' },
        height: { type: 'number' },
        name: { type: 'string', description: 'The name of the new layer. Default: the name of the file.' },
        scaleMode: { type: 'string', enum: ['FILL', 'FIT', 'CROP', 'TILE'], description: 'Default FILL.' },
        file: FILE,
      },
      required: ['path'],
      additionalProperties: false,
    },
    command: 'place_image',
  },
  {
    name: 'figma_show',
    description: 'Selects nodes and brings them into view in the user\'s Figma window (it goes to their page), so the user sees what you mean.',
    inputSchema: { type: 'object', properties: { nodes: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50 }, file: FILE }, required: ['nodes'], additionalProperties: false },
    command: 'show',
  },
];

const INSTRUCTIONS =
  'Figma Bridge reads and edits the Figma file open in the user\'s Figma desktop app, through a plugin running there. It has no limit of calls, unlike Figma\'s own MCP server. ' +
  'Start with figma_status. Use figma_tree and figma_find for structure and numbers, figma_screenshot to look (several nodes per call; `saveTo` also writes them as files), figma_audit to measure a frame for overlap, clipping and text problems before and after layout work, figma_place_image to bring a picture from this computer, and figma_run for anything else, edits included. ' +
  'Other agents may be working in the same file: name nodes and pages by id, never by "the current page" or the selection, and touch only what is yours. ' +
  'What you change shows in the user\'s open file at once; each figma_run or figma_place_image call is one step of the user\'s Ctrl+Z. If a tool says the plugin is not running, tell the user: only they can start it.';

const MAX_TEXT = 60_000;

function clip(text) {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n… (cut: ${text.length - MAX_TEXT} more characters)` : text;
}

/** What the plugin answered, as the content of a tool result: its text, then each picture after a line that names it. */
export function toContent(result) {
  const content = [];
  const texts = [];
  if (typeof result?.text === 'string' && result.text) texts.push(result.text);
  if (result && 'value' in result) texts.push(typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2) ?? 'undefined');
  if (Array.isArray(result?.logs) && result.logs.length > 0) texts.push(`log:\n${result.logs.join('\n')}`);
  if (Array.isArray(result?.errors) && result.errors.length > 0) texts.push(result.errors.join('\n'));
  if (texts.length > 0) content.push({ type: 'text', text: clip(texts.join('\n\n')) });
  const images = Array.isArray(result?.images) ? result.images : [];
  images.forEach((image, index) => {
    content.push({ type: 'text', text: `[image ${index + 1}] ${image.name ?? ''} (${image.id ?? ''}) ${image.width ?? '?'}×${image.height ?? '?'} px` });
    content.push({ type: 'image', data: image.data, mimeType: image.mime ?? 'image/png' });
  });
  if (content.length === 0) content.push({ type: 'text', text: 'Done.' });
  return content;
}

const IMAGE_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/svg+xml': '.svg' };
const PLACEABLE = ['.png', '.jpg', '.jpeg', '.gif'];
const MAX_PLACE_BYTES = 16 * 1024 * 1024;

const inside = (root, target) => {
  const rest = relative(root, target);
  return rest === '' || (!rest.startsWith('..') && !isAbsolute(rest));
};

/**
 * The folder pictures may be written in: inside the folder the agent works in (this process's own), or one of the
 * folders the user listed in FIGMA_BRIDGE_WRITE_DIRS. A tool of this server never writes anywhere else.
 */
function writeFolder(saveTo, cwd) {
  const dir = resolve(cwd, String(saveTo));
  const roots = [cwd, ...String(process.env.FIGMA_BRIDGE_WRITE_DIRS ?? '').split(delimiter).filter(Boolean)].map((root) => resolve(root));
  if (!roots.some((root) => inside(root, dir))) throw new BridgeError('outside', `saveTo must be a folder inside the one this agent works in (${cwd}).`);
  return dir;
}

const fileName = (text) =>
  String(text)
    .normalize('NFKD')
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'node';

/** Writes the pictures the plugin sent as files named after each node and its id; gives the line of each one. */
function saveImages(images, dir) {
  mkdirSync(dir, { recursive: true });
  const used = new Set();
  return images.map((image) => {
    const ext = IMAGE_EXT[image.mime] ?? '.png';
    const base = `${fileName(image.name)}-${fileName(String(image.id).replace(/[:;]/g, '-'))}`;
    let name = base;
    for (let copy = 2; used.has(name.toLowerCase()); copy += 1) name = `${base}-${copy}`;
    used.add(name.toLowerCase());
    const path = join(dir, name + ext);
    writeFileSync(path, Buffer.from(image.data, 'base64'));
    return `${path} (${image.width}×${image.height} px)`;
  });
}

/** The picture file of figma_place_image, read here: the plugin has no disk. */
function readPicture(params, cwd) {
  const { path, ...rest } = params;
  const full = resolve(cwd, String(path ?? ''));
  if (!PLACEABLE.includes(extname(full).toLowerCase())) throw new BridgeError('bad_request', 'The picture must be a PNG, JPG or GIF file.');
  if (!existsSync(full) || !statSync(full).isFile()) throw new BridgeError('not_found', `No file at ${full}.`);
  if (statSync(full).size > MAX_PLACE_BYTES) throw new BridgeError('too_large', 'The picture is larger than 16 MB.');
  return { ...rest, fileName: basename(full), data: readFileSync(full).toString('base64') };
}

export async function callTool(bridge, name, args = {}, { cwd = process.cwd() } = {}) {
  const tool = TOOLS.find((entry) => entry.name === name);
  if (!tool) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  const { file, timeoutSeconds, ...params } = args ?? {};
  try {
    let sent = params;
    let dir = null;
    if (name === 'figma_screenshot') {
      const { saveTo, inline: _inline, ...rest } = params;
      sent = rest;
      if (rest.format === 'svg' && saveTo === undefined) throw new BridgeError('bad_request', 'An SVG cannot be shown as a picture: give saveTo, the folder to write it in.');
      // Refused before Figma is asked for anything.
      if (saveTo !== undefined) dir = writeFolder(saveTo, cwd);
    }
    if (name === 'figma_place_image') sent = readPicture(params, cwd);
    const result = await bridge.call(tool.command, sent, { ...(typeof file === 'string' && file ? { file } : {}), timeoutMs: (typeof timeoutSeconds === 'number' ? timeoutSeconds : 120) * 1000 });
    if (dir) {
      const images = Array.isArray(result?.images) ? result.images : [];
      const lines = saveImages(images, dir);
      const shown = params.inline !== false && params.format !== 'svg';
      return { content: toContent({ text: lines.length > 0 ? `Saved:\n${lines.join('\n')}` : 'Nothing was saved.', errors: result?.errors, images: shown ? images : [] }) };
    }
    return { content: toContent(result) };
  } catch (error) {
    return { content: [{ type: 'text', text: String(error?.message ?? error) }], isError: true };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// MCP over stdio (JSON-RPC, one message per line)

export function createMcp(bridge) {
  /** Answers one message; null when it asks for no answer. */
  return async function handle(message) {
    const { id, method, params } = message ?? {};
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    const fail = (code, text) => ({ jsonrpc: '2.0', id, error: { code, message: text } });
    if (typeof method !== 'string') return null;
    // A notification asks for no answer.
    if (id === undefined || id === null) return null;
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'figma-bridge', version: VERSION },
          instructions: INSTRUCTIONS,
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      case 'tools/call':
        return reply(await callTool(bridge, String(params?.name ?? ''), params?.arguments ?? {}));
      case 'resources/list':
        return reply({ resources: [] });
      case 'prompts/list':
        return reply({ prompts: [] });
      default:
        return fail(-32601, `Method not found: ${method}`);
    }
  };
}

function serveStdio(bridge, log) {
  const handle = createMcp(bridge);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  lines.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    handle(message).then(
      (answer) => answer && write(answer),
      (error) => {
        log(`failed: ${error?.message ?? error}`);
        if (message?.id !== undefined && message?.id !== null) write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: String(error?.message ?? error) } });
      },
    );
  });
  // The agent is gone: so is this process (another bridge takes the hub's place on its next call).
  lines.on('close', () => {
    void bridge.close().finally(() => process.exit(0));
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The command line

const HELP = `Figma Bridge ${VERSION}

  node bridge.mjs            the MCP server, over stdio (what an agent starts)
  node bridge.mjs --pair     copies the key to the clipboard, to paste once in the plugin's window
  node bridge.mjs --status   says whether the plugin is connected, and in which files
  node bridge.mjs --help

Port: FIGMA_BRIDGE_PORT (default ${DEFAULT_PORT}); the same port must be in plugin/manifest.json and in plugin/ui.html.
`;

async function main(argv) {
  const port = Number(process.env.FIGMA_BRIDGE_PORT) || DEFAULT_PORT;
  const log = (text) => process.stderr.write(`[figma-bridge] ${text}\n`);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return;
  }
  const key = loadKey();
  if (argv.includes('--pair')) {
    // The key goes to the clipboard, not to the screen or a log.
    const ways = process.platform === 'win32' ? [['clip', []]] : process.platform === 'darwin' ? [['pbcopy', []]] : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]];
    const copied = ways.some(([command, args]) => spawnSync(command, args, { input: key }).status === 0);
    process.stdout.write(copied ? 'The key is in the clipboard. Paste it in the Figma Bridge window in Figma and press Save.\n' : `Could not reach the clipboard. The key is in this file: ${keyPath()}\n`);
    return;
  }
  const bridge = createBridge({ port, key, log });
  if (argv.includes('--status')) {
    try {
      // No bridge was open: this process holds the port for a moment, and the plugin's window needs a few seconds to find it.
      if (await bridge.start()) await sleep(4_000);
      const status = await bridge.status();
      const plugins = status.plugins ?? [];
      process.stdout.write(plugins.length === 0 ? 'The plugin is not connected. Open the file in Figma and run Plugins > Development > Figma Bridge.\n' : `Connected in: ${plugins.map((plugin) => `"${plugin.file}" (page "${plugin.page}")`).join(', ')}\n`);
    } catch (error) {
      process.stdout.write(`${error?.message ?? error}\n`);
    }
    // A status asked while this process holds the hub waits a little for the plugin's next poll.
    await bridge.close();
    return;
  }
  await bridge.start();
  serveStdio(bridge, log);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`[figma-bridge] ${error?.stack ?? error}\n`);
    process.exit(1);
  });
}
