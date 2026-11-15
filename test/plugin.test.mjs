// The plugin's commands, run here with a stand-in for Figma's document: the audit, the tree, find and run.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const CODE = readFileSync(new URL('../plugin/code.js', import.meta.url), 'utf8');

/** A document made of plain objects shaped like Figma's nodes, and the plugin's commands loaded over it. */
function load(build) {
  let next = 1;
  const byId = new Map();
  const make = (type, name, x, y, w, h, extra = {}, children = []) => {
    const node = { id: `1:${next++}`, type, name, visible: true, absoluteBoundingBox: { x, y, width: w, height: h }, parent: null, ...(type === 'TEXT' ? {} : { fills: [] }), ...extra };
    if (type !== 'TEXT' && type !== 'RECTANGLE') {
      node.children = children;
      node.appendChild = (child) => {
        node.children.push(child);
        child.parent = node;
      };
    }
    for (const child of children) child.parent = node;
    node.exportAsync = async () => new Uint8Array([1, 2, 3]);
    byId.set(node.id, node);
    return node;
  };
  const text = (name, characters, x, y, w, h, extra = {}) => make('TEXT', name, x, y, w, h, { characters, fontSize: 16, lineHeight: { unit: 'AUTO' }, textAutoResize: 'WIDTH_AND_HEIGHT', ...extra });
  const page = { id: '0:1', type: 'PAGE', name: 'Page 1', children: [], selection: [], parent: null, loadAsync: async () => undefined };
  page.findAll = (match) => {
    const out = [];
    const walk = (node) => {
      for (const child of node.children ?? []) {
        if (match(child)) out.push(child);
        walk(child);
      }
    };
    walk(page);
    return out;
  };
  const roots = build({ make, text });
  for (const root of roots) {
    root.parent = page;
    page.children.push(root);
  }
  byId.set(page.id, page);
  page.appendChild = (child) => {
    page.children.push(child);
    child.parent = page;
  };
  const shown = [];
  const figma = {
    root: { name: 'Design System', children: [page] },
    currentPage: page,
    undoSteps: 0,
    commitUndo: () => {
      figma.undoSteps += 1;
    },
    base64Decode: (data) => new Uint8Array(Buffer.from(data, 'base64')),
    // Every picture of these tests is 64 by 32.
    createImage: (bytes) => ({ hash: `hash-of-${bytes.length}-bytes`, getSizeAsync: async () => ({ width: 64, height: 32 }) }),
    createRectangle: () => {
      const node = make('RECTANGLE', 'Rectangle', 0, 0, 100, 100, { x: 0, y: 0 });
      node.resize = (width, height) => {
        node.absoluteBoundingBox.width = width;
        node.absoluteBoundingBox.height = height;
      };
      return node;
    },
    getNodeByIdAsync: async (id) => byId.get(id) ?? null,
    setCurrentPageAsync: async (to) => {
      figma.currentPage = to;
    },
    base64Encode: (bytes) => Buffer.from(bytes).toString('base64'),
    viewport: { scrollAndZoomIntoView: (nodes) => shown.push(nodes.map((node) => node.id)) },
  };
  const hook = {};
  vm.runInContext(CODE, vm.createContext({ __FIGMA_BRIDGE_TEST__: hook, figma, __html__: '' }));
  return { commands: hook.commands, figma, page, roots, shown };
}

// A window whose row of tabs sits on the lower part of its header, with a few more things an audit should tell.
function indexScreen({ make, text }) {
  const header = make('FRAME', 'Header', 0, 0, 800, 90, {}, [make('RECTANGLE', 'Banner', 0, 0, 800, 90), text('Title', 'Index', 360, 40, 80, 30, { fontSize: 24 })]);
  const tabs = make('FRAME', 'Tabs', 40, 72, 420, 40, { layoutMode: 'HORIZONTAL', itemSpacing: 4 }, [
    make('FRAME', 'Tab Unit', 40, 72, 120, 40, {}, [text('Label', 'Unit', 80, 82, 40, 20)]),
    make('FRAME', 'Tab Enemy', 164, 72, 120, 40, {}, [text('Label', 'Enemy', 196, 82, 56, 20)]),
  ]);
  const list = make('FRAME', 'List', 40, 130, 720, 230, { clipsContent: true }, [
    make('FRAME', 'Card 1', 50, 140, 200, 120, {}, [
      // A price that broke in two lines, and a word where the icon should be.
      text('Price', 'R$ 19,90', 60, 150, 40, 40, { textAutoResize: 'HEIGHT' }),
      text('Icon', 'icon', 200, 150, 30, 20),
      make('FRAME', 'Character', 60, 200, 80, 50, { dashPattern: [4, 4], strokes: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }] }),
    ]),
    // A card that hangs out of the list on the right.
    make('FRAME', 'Card 4', 700, 140, 200, 120, {}, [text('Name', 'Saber', 720, 150, 60, 20)]),
  ]);
  const buy = make('FRAME', 'Buy button', 300, 380, 120, 44, {}, [text('Label', 'Buy', 340, 392, 40, 20)]);
  const gift = make('INSTANCE', 'Gift button', 400, 384, 44, 44);
  const footer = make('FRAME', 'Footer', 0, 370, 800, 80, {}, [buy, gift, text('Note', 'Tiny', 20, 430, 30, 8, { fontSize: 8 })]);
  return [make('FRAME', 'Index', 0, 0, 800, 450, { clipsContent: true }, [header, tabs, list, footer])];
}

test('the audit finds what is wrong in a screen: tabs over the header, and the rest', async () => {
  const { commands, roots } = load(indexScreen);
  const { text } = await commands.audit({ node: roots[0].id });
  const lines = text.split('\n');
  assert.match(lines[0], /^Audit of "Index" \(1:\d+\) 800x450 px, \d+ visible layers: 7 findings \(/);
  const has = (kind, pattern) => assert.ok(lines.some((line) => line.startsWith(`- [${kind}] `) && pattern.test(line)), `${kind} ${pattern}\n${text}`);
  // The tabs sit 18 px into the header.
  has('overlap', /"Header" \(1:\d+\) and "Tabs" \(1:\d+\) overlap by 420x18 px \(in "Index"/);
  has('overlap', /"Buy button" \(1:\d+\) and "Gift button" \(1:\d+\) overlap by 20x40 px \(in "Footer"/);
  has('clipped', /"Card 4" \(1:\d+\) is cut by "List" \(1:\d+\): 140 px on the right/);
  has('short text wraps', /"Price" \(1:\d+\) "R\$ 19,90" takes 2 lines \(its box is 40 px wide\)/);
  has('placeholder text', /"Icon" \(1:\d+\) says "icon"/);
  has('placeholder box', /"Character" \(1:\d+\) is a dashed box with no art in it \(80x50 px\)/);
  has('tiny text', /"Note" \(1:\d+\) "Tiny" is 8 px/);
  // The tabs of the row itself are placed by auto layout: side by side is not an overlap.
  assert.ok(!lines.some((line) => /Tab Unit.*Tab Enemy/.test(line)), text);
});

test('the audit says so when it finds nothing, and what it does not look at', async () => {
  const { commands, roots } = load(({ make, text }) => [
    make('FRAME', 'Popup', 100, 100, 400, 300, { clipsContent: true }, [
      make('RECTANGLE', 'Background', 100, 100, 400, 300),
      // A title with a copy right behind it (an outline made by hand): the same words, not two texts in a fight.
      text('Title shadow', 'Rewards', 221, 121, 160, 30),
      text('Title', 'Rewards', 220, 120, 160, 30),
      make('FRAME', 'Button', 220, 320, 160, 44, {}, [make('RECTANGLE', 'Fill', 220, 320, 160, 44), text('Label', 'Claim', 270, 332, 60, 20)]),
    ]),
  ]);
  const { text } = await commands.audit({ node: roots[0].id, screenshot: true });
  assert.match(text, /visible layers: no problem found\. The checks cover .* they do not judge style, spacing or colors\.$/);
  await assert.rejects(commands.audit({ node: 'page' }), /Audit a frame, a component or a section, not a whole page/);
});

test('the audit tells texts drawn over each other, text larger than its box, and what a clipping frame hides', async () => {
  const { commands, roots } = load(({ make, text }) => [
    make('FRAME', 'Card', 0, 0, 300, 200, {}, [
      text('Name', 'Legendary Saber', 10, 10, 150, 20),
      text('Level', 'Lv. 50', 140, 12, 50, 20),
      text('Long', 'A very long description', 10, 60, 100, 20, { textAutoResize: 'NONE', absoluteRenderBounds: { x: 10, y: 60, width: 190, height: 20 } }),
      make('FRAME', 'Strip', 10, 100, 100, 40, { clipsContent: true }, [text('Gone', 'Hidden', 200, 110, 50, 20)]),
      // A list made to scroll is longer than its window, and a row out of sight is over nothing.
      make('FRAME', 'Rows', 10, 150, 280, 20, { clipsContent: true, overflowDirection: 'VERTICAL' }, [
        make('FRAME', 'Row list', 10, 150, 280, 60, {}, [text('Row 1', 'Sword', 20, 150, 60, 20), text('Row 3', 'Shield', 20, 176, 60, 20)]),
      ]),
      text('Footer note', 'Shields are new', 20, 174, 120, 20),
      // The frame of a window covers it all: a close button that sticks out of it is how the window is drawn.
      make('FRAME', 'Window', 180, 30, 100, 60, {}, [make('INSTANCE', 'Window frame', 180, 30, 100, 60), make('INSTANCE', 'Close', 265, 20, 30, 30)]),
      // Hidden layers are not looked at.
      make('FRAME', 'Old', 0, 0, 300, 200, { visible: false }, [text('Old text', 'Level', 140, 12, 50, 20)]),
    ]),
  ]);
  const { text } = await commands.audit({ node: roots[0].id });
  assert.match(text, /\[text over text\] "Name" \(1:\d+\) "Legendary Saber" and "Level" \(1:\d+\) "Lv\. 50" are drawn over each other by 20x18 px/);
  assert.match(text, /\[text overflows its box\] "Long" \(1:\d+\) "A very long description" goes past its box of 100x20 px: 90 px on the right/);
  assert.match(text, /\[hidden by clipping\] "Gone" \(1:\d+\) is entirely outside "Strip" \(1:\d+\), which clips its content/);
  assert.match(text, /: 3 findings \(/);
});

test('the tree lists the layers with positions relative to the node asked, and stops at the depth', async () => {
  const { commands, roots } = load(indexScreen);
  const { text } = await commands.tree({ node: roots[0].id, depth: 2 });
  const lines = text.split('\n');
  assert.match(lines[0], /^Positions are relative to the top left of "Index"/);
  assert.match(lines[1], /^1:\d+ FRAME "Index" 0,0 800x450 clips$/);
  assert.ok(lines.includes(`  ${roots[0].children[1].id} FRAME "Tabs" 40,72 420x40 layout=H gap=4 pad=0/0/0/0`), text);
  assert.ok(lines.some((line) => /^ {4}1:\d+ TEXT "Title" 360,40 80x30 text="Index" size=24 resize=WIDTH_AND_HEIGHT$/.test(line)), text);
  assert.ok(lines.some((line) => /^ {4}1:\d+ FRAME "Card 1" 50,140 200x120 \(\+3 children\)$/.test(line)), text);
  // A list too long says what it left out.
  const short = await commands.tree({ node: roots[0].id, depth: 5, maxLines: 5 });
  assert.match(short.text, /… \d+ more nodes not listed/);
  await assert.rejects(commands.tree({ node: '9:99' }), /No node with the id 9:99 in this file/);
});

test('find looks for a part of the name and a type', async () => {
  const { commands } = load(indexScreen);
  const tabs = await commands.find({ query: 'tab' });
  assert.deepEqual(
    tabs.text.split('\n').map((line) => line.replace(/^1:\d+ /, '')),
    ['FRAME "Tabs" 420x40 in "Index"', 'FRAME "Tab Unit" 120x40 in "Tabs"', 'FRAME "Tab Enemy" 120x40 in "Tabs"'],
  );
  assert.equal((await commands.find({ type: 'instance' })).text.replace(/^1:\d+ /, ''), 'INSTANCE "Gift button" 44x44 in "Footer"');
  assert.equal((await commands.find({ query: 'nothing like this' })).text, 'Nothing found.');
  assert.match((await commands.find({ type: 'TEXT', limit: 2 })).text, /… \d+ more: narrow the query or raise the limit\.$/);
  await assert.rejects(commands.find({}), /Give a query, a type, or both/);
});

test('run gives the value of the script, its log and its pictures, and says when the code does not parse', async () => {
  const { commands, roots } = load(indexScreen);
  const id = roots[0].id;
  const answer = await commands.run({
    code: `const node = await figma.getNodeByIdAsync(${JSON.stringify(id)});\nnode.name = 'Index v2';\nlog('renamed', { to: node.name });\nconst image = await shot(node);\nreturn { node, image, missing: undefined, pages: figma.root.children.length };`,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(answer.value)), { node: { id, type: 'FRAME', name: 'Index v2' }, image: '[image 1]', missing: null, pages: 1 });
  assert.deepEqual([...answer.logs], ['renamed {"to":"Index v2"}']);
  assert.deepEqual(JSON.parse(JSON.stringify(answer.images)), [{ id, name: 'Index v2', width: 800, height: 450, mime: 'image/png', data: 'AQID' }]);
  assert.equal(roots[0].name, 'Index v2');
  await assert.rejects(commands.run({ code: 'return (;' }), /The code does not parse/);
  await assert.rejects(commands.run({ code: 'throw new Error("no such font")' }), /no such font/);
});

test('pictures are scaled to fit, several per call, and a bad id does not lose the others', async () => {
  const { commands, roots } = load(indexScreen);
  const answer = await commands.screenshot({ nodes: [roots[0].id, '9:99'], maxSize: 400 });
  assert.deepEqual(JSON.parse(JSON.stringify(answer)), { images: [{ id: roots[0].id, name: 'Index', width: 400, height: 225, mime: 'image/png', data: 'AQID' }], errors: ['9:99: No node with the id 9:99 in this file.'] });
});

test('a vector is exported as SVG, at the size of the node', async () => {
  const { commands, roots } = load(indexScreen);
  const answer = await commands.screenshot({ nodes: [roots[0].id], format: 'svg', maxSize: 100 });
  assert.deepEqual(JSON.parse(JSON.stringify(answer.images)), [{ id: roots[0].id, name: 'Index', width: 800, height: 450, mime: 'image/svg+xml', data: 'AQID' }]);
});

test('a picture becomes the fill of a placeholder, or a new layer of its own size or of the size asked', async () => {
  const { commands, page, roots } = load(indexScreen);
  const character = roots[0].children[2].children[0].children[2];
  assert.equal(character.name, 'Character');
  const filled = await commands.placeImage({ data: 'AQID', fileName: 'ronin.png', fillOf: character.id, scaleMode: 'FIT' });
  assert.equal(filled.text, `The picture "ronin.png" (64x32 px) is now the fill of "Character" (${character.id}).`);
  assert.deepEqual(JSON.parse(JSON.stringify(character.fills)), [{ type: 'IMAGE', imageHash: 'hash-of-3-bytes', scaleMode: 'FIT' }]);
  // With its art in, the dashed box is no longer a placeholder for the audit.
  assert.doesNotMatch((await commands.audit({ node: roots[0].id })).text, /placeholder box/);
  // A new layer in a frame: one size given, the other keeps the proportion of the picture.
  const placed = await commands.placeImage({ data: 'AQID', fileName: 'gem.png', parent: roots[0].id, width: 128, x: 10, y: 20 });
  assert.match(placed.text, /^Placed the picture "gem\.png" \(64x32 px\) as "gem" \(1:\d+\), 128x64 px, in "Index" \(1:\d+\)\.$/);
  const layer = roots[0].children.at(-1);
  assert.deepEqual([layer.name, layer.x, layer.y, layer.absoluteBoundingBox.width, layer.absoluteBoundingBox.height], ['gem', 10, 20, 128, 64]);
  assert.deepEqual(JSON.parse(JSON.stringify(layer.fills)), [{ type: 'IMAGE', imageHash: 'hash-of-3-bytes', scaleMode: 'FILL' }]);
  // No parent and no size: the current page, at the size of the picture, under the name asked.
  const loose = await commands.placeImage({ data: 'AQID', fileName: 'coin.png', name: 'Coin art' });
  assert.match(loose.text, /as "Coin art" \(1:\d+\), 64x32 px, in "Page 1" \(0:1\)\.$/);
  assert.equal(page.children.at(-1).name, 'Coin art');
  await assert.rejects(commands.placeImage({ fileName: 'x.png' }), /No picture came with the command/);
  await assert.rejects(commands.placeImage({ data: 'AQID', fillOf: page.id }), /"Page 1" \(0:1\) cannot have a fill/);
  // A rectangle holds no layers.
  await assert.rejects(commands.placeImage({ data: 'AQID', parent: roots[0].children[0].children[0].id }), /"Banner" \(1:\d+\) cannot hold other layers/);
});

test('only the commands that change the document end a step of the undo', () => {
  const { commands, figma } = load(indexScreen);
  for (const command of ['status', 'tree', 'find', 'screenshot', 'audit', 'show']) commands.endStep(command);
  assert.equal(figma.undoSteps, 0);
  commands.endStep('run');
  commands.endStep('place_image');
  assert.equal(figma.undoSteps, 2);
});

test('show selects the layers and brings them into view', async () => {
  const { commands, page, roots, shown } = load(indexScreen);
  const header = roots[0].children[0];
  const answer = await commands.show({ nodes: [header.id] });
  assert.match(answer.text, /^Showing "Header" \(1:\d+\) on the page "Page 1"\.$/);
  assert.deepEqual(Array.from(page.selection, (node) => node.id), [header.id]);
  // The lists were made inside the plugin's own context: compared by what they hold.
  assert.deepEqual(JSON.parse(JSON.stringify(shown)), [[header.id]]);
});
