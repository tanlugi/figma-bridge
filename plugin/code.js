// Figma Bridge plugin: runs, in this file, the commands the local Figma Bridge server sends (see README.md).
// The window (ui.html) talks to the server on this computer; this file is the only part that touches the document.
// Plain script, no build step, and syntax the plugin sandbox of any recent Figma understands.

var BRIDGE_VERSION = '0.1.0';
var MAX_FINDINGS = 80;

// ---------------------------------------------------------------------------------------------------------------------
// Small helpers

function num(value) {
  return Math.round(value * 10) / 10;
}

function isMixed(value) {
  return typeof value === 'symbol';
}

function boxOf(node) {
  var b = node.absoluteBoundingBox;
  return b ? { x: b.x, y: b.y, w: b.width, h: b.height } : null;
}

/** Where the node is really drawn (the glyphs of a text, a shadow): its box when Figma gives none. */
function drawnBoxOf(node) {
  var b = node.absoluteRenderBounds || node.absoluteBoundingBox;
  return b ? { x: b.x, y: b.y, w: b.width, h: b.height } : null;
}

function intersection(a, b) {
  var x = Math.max(a.x, b.x);
  var y = Math.max(a.y, b.y);
  var w = Math.min(a.x + a.w, b.x + b.w) - x;
  var h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x: x, y: y, w: w, h: h } : null;
}

function contains(outer, inner, slack) {
  return inner.x >= outer.x - slack && inner.y >= outer.y - slack && inner.x + inner.w <= outer.x + outer.w + slack && inner.y + inner.h <= outer.y + outer.h + slack;
}

/** How far `inner` goes past each side of `outer`, in words; nothing when it stays within the slack. */
function sidesPast(outer, inner, slack) {
  var sides = [];
  if (inner.x < outer.x - slack) sides.push(num(outer.x - inner.x) + ' px on the left');
  if (inner.y < outer.y - slack) sides.push(num(outer.y - inner.y) + ' px on the top');
  if (inner.x + inner.w > outer.x + outer.w + slack) sides.push(num(inner.x + inner.w - outer.x - outer.w) + ' px on the right');
  if (inner.y + inner.h > outer.y + outer.h + slack) sides.push(num(inner.y + inner.h - outer.y - outer.h) + ' px on the bottom');
  return sides;
}

function label(node) {
  return '"' + String(node.name).slice(0, 60) + '" (' + node.id + ')';
}

function hex(paints) {
  if (!paints || isMixed(paints) || !paints.length) return '';
  for (var i = paints.length - 1; i >= 0; i -= 1) {
    var paint = paints[i];
    if (paint.visible === false) continue;
    if (paint.type !== 'SOLID') return paint.type.toLowerCase().replace('gradient_', 'gradient-');
    var part = function (value) {
      var text = Math.round(value * 255).toString(16);
      return text.length < 2 ? '0' + text : text;
    };
    var alpha = paint.opacity !== undefined && paint.opacity < 1 ? ' ' + Math.round(paint.opacity * 100) + '%' : '';
    return '#' + part(paint.color.r) + part(paint.color.g) + part(paint.color.b) + alpha;
  }
  return '';
}

async function nodeOf(ref) {
  if (!ref || ref === 'page') return figma.currentPage;
  if (ref === 'selection') {
    var selected = figma.currentPage.selection[0];
    if (!selected) throw new Error('Nothing is selected in the file.');
    return selected;
  }
  var node = await figma.getNodeByIdAsync(String(ref));
  if (!node) throw new Error('No node with the id ' + ref + ' in this file.');
  if (node.type === 'PAGE') await node.loadAsync();
  return node;
}

function pageOf(node) {
  var at = node;
  while (at && at.type !== 'PAGE') at = at.parent;
  return at || null;
}

// ---------------------------------------------------------------------------------------------------------------------
// status

function status() {
  return {
    text: [
      'Figma Bridge ' + BRIDGE_VERSION + ' is running in the file "' + figma.root.name + '".',
      'Current page: "' + figma.currentPage.name + '" (' + figma.currentPage.id + ')',
      'Pages: ' +
        figma.root.children
          .map(function (page) {
            return '"' + page.name + '" (' + page.id + ')';
          })
          .join(', '),
      'Selection: ' +
        (figma.currentPage.selection.length === 0
          ? 'nothing'
          : figma.currentPage.selection
              .slice(0, 20)
              .map(function (node) {
                return node.type + ' ' + label(node);
              })
              .join(', ')),
    ].join('\n'),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// tree

function describe(node, origin) {
  var parts = [node.id, node.type, '"' + String(node.name).slice(0, 80) + '"'];
  var b = boxOf(node);
  if (b) parts.push(num(b.x - origin.x) + ',' + num(b.y - origin.y) + ' ' + num(b.w) + 'x' + num(b.h));
  if (node.visible === false) parts.push('hidden');
  if (typeof node.opacity === 'number' && node.opacity < 1) parts.push('opacity=' + num(node.opacity));
  if (typeof node.rotation === 'number' && Math.abs(node.rotation) > 0.01) parts.push('rot=' + num(node.rotation));
  if (node.layoutMode && node.layoutMode !== 'NONE') {
    parts.push('layout=' + (node.layoutMode === 'HORIZONTAL' ? 'H' : node.layoutMode === 'VERTICAL' ? 'V' : node.layoutMode));
    parts.push('gap=' + num(node.itemSpacing || 0));
    parts.push('pad=' + [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft].map(function (v) { return num(v || 0); }).join('/'));
  }
  if (node.layoutPositioning === 'ABSOLUTE') parts.push('absolute');
  if (node.clipsContent === true) parts.push('clips');
  if (node.type === 'TEXT') {
    parts.push('text="' + String(node.characters).replace(/\s+/g, ' ').slice(0, 60) + '"');
    if (!isMixed(node.fontSize)) parts.push('size=' + num(node.fontSize));
    if (node.fontName && !isMixed(node.fontName)) parts.push('font="' + node.fontName.family + ' ' + node.fontName.style + '"');
    if (node.textAutoResize) parts.push('resize=' + node.textAutoResize);
  }
  var fill = 'fills' in node ? hex(node.fills) : '';
  if (fill) parts.push('fill=' + fill);
  var stroke = 'strokes' in node ? hex(node.strokes) : '';
  if (stroke) parts.push('stroke=' + stroke + (typeof node.strokeWeight === 'number' ? ' ' + num(node.strokeWeight) : ''));
  if (typeof node.cornerRadius === 'number' && node.cornerRadius > 0) parts.push('radius=' + num(node.cornerRadius));
  return parts.join(' ');
}

async function tree(params) {
  var root = await nodeOf(params.node);
  var depth = params.depth || 3;
  var maxLines = params.maxLines || 400;
  var origin = boxOf(root) || { x: 0, y: 0 };
  var lines = [];
  var cut = 0;
  var walk = function (node, level) {
    if (lines.length >= maxLines) {
      cut += 1;
      return;
    }
    var children = 'children' in node ? node.children : [];
    var line = new Array(level + 1).join('  ') + describe(node, origin);
    if (children.length > 0 && level >= depth) line += ' (+' + children.length + ' children)';
    lines.push(line);
    if (level >= depth) return;
    for (var i = 0; i < children.length; i += 1) walk(children[i], level + 1);
  };
  walk(root, 0);
  if (cut > 0) lines.push('… ' + cut + ' more nodes not listed: ask for a deeper node, a smaller depth or more maxLines.');
  return { text: 'Positions are relative to the top left of ' + label(root) + '.\n' + lines.join('\n') };
}

// ---------------------------------------------------------------------------------------------------------------------
// find

async function find(params) {
  var query = String(params.query || '').toLowerCase();
  var type = params.type ? String(params.type).toUpperCase() : '';
  var limit = params.limit || 60;
  var pages = [figma.currentPage];
  if (params.page === 'all') pages = figma.root.children.slice();
  else if (params.page) {
    var wanted = String(params.page).toLowerCase();
    pages = figma.root.children.filter(function (page) {
      return page.id === params.page || page.name.toLowerCase() === wanted;
    });
    if (pages.length === 0)
      pages = figma.root.children.filter(function (page) {
        return page.name.toLowerCase().indexOf(wanted) >= 0;
      });
    if (pages.length === 0) throw new Error('No page matches "' + params.page + '".');
  }
  if (!query && !type) throw new Error('Give a query, a type, or both.');
  var lines = [];
  var total = 0;
  for (var p = 0; p < pages.length; p += 1) {
    var page = pages[p];
    await page.loadAsync();
    var found = page.findAll(function (node) {
      return (!type || node.type === type) && (!query || String(node.name).toLowerCase().indexOf(query) >= 0);
    });
    total += found.length;
    for (var i = 0; i < found.length && lines.length < limit; i += 1) {
      var node = found[i];
      var b = boxOf(node);
      lines.push(node.id + ' ' + node.type + ' "' + String(node.name).slice(0, 80) + '"' + (b ? ' ' + num(b.w) + 'x' + num(b.h) : '') + (pages.length > 1 ? ' page="' + page.name + '"' : '') + (node.parent && node.parent.type !== 'PAGE' ? ' in "' + String(node.parent.name).slice(0, 40) + '"' : ''));
    }
  }
  if (total === 0) return { text: 'Nothing found.' };
  return { text: lines.join('\n') + (total > lines.length ? '\n… ' + (total - lines.length) + ' more: narrow the query or raise the limit.' : '') };
}

// ---------------------------------------------------------------------------------------------------------------------
// screenshot

async function picture(node, scale, maxSize, format) {
  var b = boxOf(node);
  if (!b || b.w <= 0 || b.h <= 0) throw new Error(label(node) + ' has no size to draw.');
  if (format === 'svg') {
    var svg = await node.exportAsync({ format: 'SVG' });
    return { id: node.id, name: node.name, width: Math.round(b.w), height: Math.round(b.h), mime: 'image/svg+xml', data: figma.base64Encode(svg) };
  }
  var fit = Math.min(scale || 1, (maxSize || 1600) / Math.max(b.w, b.h));
  var value = Math.max(0.01, fit);
  var bytes = await node.exportAsync({ format: format === 'jpg' ? 'JPG' : 'PNG', constraint: { type: 'SCALE', value: value } });
  return { id: node.id, name: node.name, width: Math.round(b.w * value), height: Math.round(b.h * value), mime: format === 'jpg' ? 'image/jpeg' : 'image/png', data: figma.base64Encode(bytes) };
}

async function screenshot(params) {
  var ids = params.nodes || [];
  var images = [];
  var errors = [];
  for (var i = 0; i < ids.length; i += 1) {
    try {
      images.push(await picture(await nodeOf(ids[i]), params.scale, params.maxSize, params.format));
    } catch (error) {
      errors.push(ids[i] + ': ' + String((error && error.message) || error));
    }
  }
  return { images: images, errors: errors };
}

// ---------------------------------------------------------------------------------------------------------------------
// audit: measures a frame and says what is wrong with its layout

var PLACEHOLDER_WORDS = ['icon', 'image', 'img', 'placeholder', 'eye', 'gift', 'logo', 'avatar', 'thumbnail', 'lorem ipsum'];
var CONTROL_NAME = /button|btn\b|\btab\b|toggle|input/i;

/** Every visible node under the root, with what the checks need. Hidden layers and what is inside them are left out. */
function collect(root) {
  var entries = [];
  var walk = function (node, parent, clips) {
    if (node.visible === false) return null;
    if (typeof node.opacity === 'number' && node.opacity === 0) return null;
    var entry = { node: node, parent: parent, box: boxOf(node), drawn: drawnBoxOf(node), clips: clips, hasText: node.type === 'TEXT', children: [] };
    // The part of it a person sees: what the frames that clip leave of it.
    entry.seen = entry.drawn;
    for (var c = 0; c < clips.length && entry.seen; c += 1) entry.seen = intersection(entry.seen, clips[c].box);
    entries.push(entry);
    var inner = clips;
    if (node.clipsContent === true && entry.box) inner = clips.concat([entry]);
    var children = 'children' in node ? node.children : [];
    for (var i = 0; i < children.length; i += 1) {
      var child = walk(children[i], entry, inner);
      if (!child) continue;
      entry.children.push(child);
      if (child.hasText) entry.hasText = true;
    }
    return entry;
  };
  walk(root, null, []);
  return entries;
}

function isControl(entry) {
  return entry.hasText || entry.node.type === 'INSTANCE' || CONTROL_NAME.test(String(entry.node.name));
}

/**
 * How many lines a text takes, or 0 when it cannot be told. A box that grows with its text (fixed width, free height)
 * says it by its height; a box of a fixed size says nothing, so there the height of the glyphs is what counts.
 */
function lineCount(entry) {
  var node = entry.node;
  if (isMixed(node.fontSize)) return 0;
  var height = node.fontSize * 1.25;
  var own = node.lineHeight;
  if (own && !isMixed(own)) {
    if (own.unit === 'PIXELS') height = own.value;
    else if (own.unit === 'PERCENT') height = (node.fontSize * own.value) / 100;
  }
  if (!(height > 0)) return 0;
  if (node.textAutoResize === 'HEIGHT') return entry.box ? Math.round(entry.box.h / height) : 0;
  if (node.textAutoResize === 'NONE' || node.textAutoResize === 'TRUNCATE') {
    if (!node.absoluteRenderBounds) return 0;
    return entry.drawn.h > height * 1.5 ? Math.max(2, Math.round(entry.drawn.h / height)) : 1;
  }
  // A box that follows its text in both directions has one line for each line the text itself has.
  return 0;
}

function auditEntries(root, options) {
  var entries = collect(root);
  var findings = [];
  var add = function (kind, text) {
    findings.push({ kind: kind, text: text });
  };
  var rootBox = boxOf(root);
  var minFont = (options && options.minFont) || 10;
  var texts = entries.filter(function (entry) {
    return entry.node.type === 'TEXT' && entry.drawn && String(entry.node.characters).trim() !== '';
  });
  var shownTexts = texts.filter(function (entry) {
    return entry.seen;
  });

  // Texts drawn over each other. A copy of the same words right behind (an outline or a shadow made by hand) is not one.
  // Only what is seen counts (a row scrolled out of a list is over nothing), and more than the 1 or 2 px by which the
  // outlines of two lines of text touch.
  for (var i = 0; i < shownTexts.length && i < 600; i += 1) {
    for (var j = i + 1; j < shownTexts.length && j < 600; j += 1) {
      var a = shownTexts[i];
      var b = shownTexts[j];
      var over = intersection(a.seen, b.seen);
      if (!over || over.w <= 2 || over.h <= 2) continue;
      var smaller = Math.min(a.seen.w * a.seen.h, b.seen.w * b.seen.h);
      if (a.node.characters === b.node.characters && smaller > 0 && (over.w * over.h) / smaller >= 0.8) continue;
      add('text over text', label(a.node) + ' "' + String(a.node.characters).slice(0, 30) + '" and ' + label(b.node) + ' "' + String(b.node.characters).slice(0, 30) + '" are drawn over each other by ' + num(over.w) + 'x' + num(over.h) + ' px');
    }
  }

  // Controls of the same parent that overlap without one being inside the other (a background behind its content is fine).
  entries.forEach(function (parent) {
    var auto = parent.node.layoutMode && parent.node.layoutMode !== 'NONE';
    var whole = parent.box ? parent.box.w * parent.box.h : 0;
    // A piece that covers half of its parent or more is what the others sit on (a window's frame, a panel's fill):
    // a header or a close button that sticks out of it is how such a window is drawn.
    var kids = parent.children.filter(function (child) {
      return child.box && isControl(child) && !(whole > 0 && (child.box.w * child.box.h) / whole >= 0.5);
    });
    for (var m = 0; m < kids.length; m += 1) {
      for (var n = m + 1; n < kids.length; n += 1) {
        var first = kids[m];
        var second = kids[n];
        // Auto layout places its own children apart; only the ones taken out of it can land on the others.
        if (auto && first.node.layoutPositioning !== 'ABSOLUTE' && second.node.layoutPositioning !== 'ABSOLUTE') continue;
        // Two texts over each other were already told above, by what is drawn.
        if (first.node.type === 'TEXT' && second.node.type === 'TEXT') continue;
        var shared = intersection(first.box, second.box);
        if (!shared || shared.w <= 2 || shared.h <= 2) continue;
        if (contains(first.box, second.box, 1) || contains(second.box, first.box, 1)) continue;
        add('overlap', label(first.node) + ' and ' + label(second.node) + ' overlap by ' + num(shared.w) + 'x' + num(shared.h) + ' px (in ' + label(parent.node) + ')');
      }
    }
  });

  // Content cut by a frame that clips, or left outside the audited frame.
  var cutAlready = [];
  entries.forEach(function (entry) {
    if (!entry.parent) return;
    var isText = entry.node.type === 'TEXT';
    if (!isText && !isControl(entry)) return;
    var area = isText ? entry.drawn : entry.box;
    if (!area) return;
    for (var up = entry.parent; up; up = up.parent) if (cutAlready.indexOf(up) >= 0) return;
    for (var c = entry.clips.length - 1; c >= 0; c -= 1) {
      var frame = entry.clips[c];
      if (contains(frame.box, area, 1)) continue;
      var visiblePart = intersection(frame.box, area);
      cutAlready.push(entry);
      // A list made to scroll is longer than its window on purpose: neither it nor its rows are told.
      var scrolls = (frame.node.overflowDirection && frame.node.overflowDirection !== 'NONE') || /scroll/i.test(String(frame.node.name)) || /scroll/i.test(String(entry.node.name));
      if (scrolls) return;
      if (!visiblePart) add('hidden by clipping', label(entry.node) + ' is entirely outside ' + label(frame.node) + ', which clips its content');
      else add('clipped', label(entry.node) + ' is cut by ' + label(frame.node) + ': ' + sidesPast(frame.box, area, 1).join(', '));
      return;
    }
    if (rootBox && root.clipsContent !== true && !contains(rootBox, area, 1)) {
      cutAlready.push(entry);
      add('outside the frame', label(entry.node) + ' goes past the edge of ' + label(root) + (intersection(rootBox, area) ? '' : ' entirely'));
    }
  });

  texts.forEach(function (entry) {
    var node = entry.node;
    var words = String(node.characters);
    // The glyphs go past the box the text was given, by more than an outline or a shadow around them would.
    if ((node.textAutoResize === 'NONE' || node.textAutoResize === 'TRUNCATE') && entry.box) {
      var past = sidesPast(entry.box, entry.drawn, Math.max(2, isMixed(node.fontSize) ? 2 : node.fontSize * 0.2));
      if (past.length > 0) add('text overflows its box', label(node) + ' "' + words.slice(0, 30) + '" goes past its box of ' + num(entry.box.w) + 'x' + num(entry.box.h) + ' px: ' + past.join(', '));
    }
    // A short label in more than one line: a price or a button text that broke.
    var lines = lineCount(entry);
    if (lines >= 2 && entry.box && words.indexOf('\n') < 0 && words.trim().length <= 14) add('short text wraps', label(node) + ' "' + words.trim() + '" takes ' + lines + ' lines (its box is ' + num(entry.box.w) + ' px wide)');
    if (PLACEHOLDER_WORDS.indexOf(words.trim().toLowerCase()) >= 0) add('placeholder text', label(node) + ' says "' + words.trim() + '": a word standing where an icon or a picture should be?');
    if (!isMixed(node.fontSize) && node.fontSize < minFont) add('tiny text', label(node) + ' "' + words.slice(0, 30) + '" is ' + num(node.fontSize) + ' px');
  });

  // A dashed box with nothing drawn in it stands for something still missing.
  entries.forEach(function (entry) {
    var node = entry.node;
    if (!node.dashPattern || !node.dashPattern.length || !('strokes' in node) || !hex(node.strokes)) return;
    // A picture in it is the art it was waiting for.
    var paints = 'fills' in node && !isMixed(node.fills) ? node.fills : [];
    for (var p = 0; p < paints.length; p += 1) if (paints[p].type === 'IMAGE' && paints[p].visible !== false) return;
    var drawnInside = entry.children.filter(function (child) {
      return child.node.type !== 'TEXT';
    });
    if (drawnInside.length === 0) add('placeholder box', label(node) + ' is a dashed box with no art in it' + (entry.box ? ' (' + num(entry.box.w) + 'x' + num(entry.box.h) + ' px)' : ''));
  });

  return { findings: findings, counted: entries.length };
}

function auditText(root, options) {
  var result = auditEntries(root, options);
  var findings = result.findings;
  var b = boxOf(root);
  var head = 'Audit of ' + label(root) + (b ? ' ' + num(b.w) + 'x' + num(b.h) + ' px' : '') + ', ' + result.counted + ' visible layers: ';
  if (findings.length === 0) return head + 'no problem found. The checks cover texts and controls that overlap, content cut or outside the frame, text that overflows or wraps, placeholders and tiny text; they do not judge style, spacing or colors.';
  var counts = {};
  findings.forEach(function (finding) {
    counts[finding.kind] = (counts[finding.kind] || 0) + 1;
  });
  var summary = Object.keys(counts)
    .map(function (kind) {
      return counts[kind] + ' ' + kind;
    })
    .join(', ');
  var lines = findings.slice(0, MAX_FINDINGS).map(function (finding) {
    return '- [' + finding.kind + '] ' + finding.text;
  });
  if (findings.length > MAX_FINDINGS) lines.push('… ' + (findings.length - MAX_FINDINGS) + ' more.');
  return head + findings.length + ' finding' + (findings.length === 1 ? '' : 's') + ' (' + summary + ').\n' + lines.join('\n');
}

async function audit(params) {
  var root = await nodeOf(params.node);
  if (root.type === 'PAGE' || root.type === 'DOCUMENT') throw new Error('Audit a frame, a component or a section, not a whole page.');
  var result = { text: auditText(root, { minFont: params.minFont }) };
  if (params.screenshot) result.images = [await picture(root, 1, 1600, 'png')];
  return result;
}

// ---------------------------------------------------------------------------------------------------------------------
// run: code the agent wrote, with the Plugin API

/** A value the answer can carry: nodes become their id, name and type; what JSON cannot hold becomes text. */
function plain(value, depth) {
  if (value === null || value === undefined) return null;
  var kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return value;
  if (kind === 'number') return isFinite(value) ? value : String(value);
  if (kind === 'symbol') return 'mixed';
  if (kind === 'function') return '[function]';
  if (kind === 'bigint') return String(value);
  if (depth > 8) return '[too deep]';
  if (value instanceof Uint8Array) return '[' + value.length + ' bytes]';
  if (Array.isArray(value))
    return value.slice(0, 2000).map(function (item) {
      return plain(item, depth + 1);
    });
  if (typeof value.id === 'string' && typeof value.type === 'string' && 'parent' in value) return { id: value.id, type: value.type, name: value.name };
  var out = {};
  var keys = Object.keys(value);
  for (var i = 0; i < keys.length && i < 500; i += 1) out[keys[i]] = plain(value[keys[i]], depth + 1);
  return out;
}

function logText(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(plain(value, 0));
  } catch (error) {
    return String(value);
  }
}

function compile(code) {
  var source = 'return (async function () {\n' + code + '\n})();';
  try {
    return new Function('figma', 'shot', 'log', source);
  } catch (error) {
    if (error && error.name === 'SyntaxError') throw new Error('The code does not parse: ' + error.message);
    // Some sandboxes have no Function constructor but do have eval.
    return (0, eval)('(function (figma, shot, log) {' + source + '})');
  }
}

async function run(params) {
  var logs = [];
  var images = [];
  var shot = async function (node, scale) {
    if (!node) throw new Error('shot() needs a node.');
    images.push(await picture(node, scale || 1, 1600, 'png'));
    return '[image ' + images.length + ']';
  };
  var log = function () {
    logs.push(Array.prototype.map.call(arguments, logText).join(' '));
  };
  var value = await compile(String(params.code || ''))(figma, shot, log);
  return { value: plain(value, 0), logs: logs, images: images };
}

// ---------------------------------------------------------------------------------------------------------------------
// place_image: a picture the server read from the user's disk

async function placeImage(params) {
  if (!params.data) throw new Error('No picture came with the command.');
  var image = figma.createImage(figma.base64Decode(params.data));
  var size = await image.getSizeAsync();
  var paint = { type: 'IMAGE', imageHash: image.hash, scaleMode: params.scaleMode || 'FILL' };
  var from = (params.fileName ? '"' + params.fileName + '" ' : '') + '(' + size.width + 'x' + size.height + ' px)';
  if (params.fillOf) {
    var target = await nodeOf(params.fillOf);
    if (!('fills' in target)) throw new Error(label(target) + ' cannot have a fill.');
    target.fills = [paint];
    return { text: 'The picture ' + from + ' is now the fill of ' + label(target) + '.' };
  }
  var parent = params.parent ? await nodeOf(params.parent) : figma.currentPage;
  if (!('appendChild' in parent)) throw new Error(label(parent) + ' cannot hold other layers.');
  var w = params.width;
  var h = params.height;
  if (!w && !h) {
    w = size.width;
    h = size.height;
  } else if (!h) h = (w * size.height) / size.width;
  else if (!w) w = (h * size.width) / size.height;
  var rect = figma.createRectangle();
  rect.name = params.name || String(params.fileName || 'Image').replace(/\.[a-z0-9]+$/i, '');
  rect.resize(w, h);
  rect.fills = [paint];
  parent.appendChild(rect);
  if (typeof params.x === 'number') rect.x = params.x;
  if (typeof params.y === 'number') rect.y = params.y;
  return { text: 'Placed the picture ' + from + ' as ' + label(rect) + ', ' + num(w) + 'x' + num(h) + ' px, in ' + label(parent) + '.' };
}

// ---------------------------------------------------------------------------------------------------------------------
// show

async function show(params) {
  var nodes = [];
  for (var i = 0; i < (params.nodes || []).length; i += 1) {
    var node = await figma.getNodeByIdAsync(String(params.nodes[i]));
    if (node && node.type !== 'PAGE' && node.type !== 'DOCUMENT') nodes.push(node);
  }
  if (nodes.length === 0) throw new Error('None of those ids is a layer of this file.');
  var page = pageOf(nodes[0]);
  if (page && page !== figma.currentPage) await figma.setCurrentPageAsync(page);
  var here = nodes.filter(function (node) {
    return pageOf(node) === figma.currentPage;
  });
  figma.currentPage.selection = here;
  figma.viewport.scrollAndZoomIntoView(here);
  return { text: 'Showing ' + here.map(label).join(', ') + ' on the page "' + figma.currentPage.name + '".' };
}

// ---------------------------------------------------------------------------------------------------------------------
// The window and the commands it brings

var COMMANDS = { status: async function () { return status(); }, tree: tree, find: find, screenshot: screenshot, audit: audit, run: run, place_image: placeImage, show: show };
/** The commands that change the document: each one ends as one step of the user's Ctrl+Z. */
var WRITES = { run: true, place_image: true };

function endStep(command) {
  if (!WRITES[command]) return;
  try {
    figma.commitUndo();
  } catch (error) {
    // An editor without it keeps its own steps.
  }
}

function info() {
  figma.ui.postMessage({ type: 'info', file: figma.root.name, page: figma.currentPage.name, version: BRIDGE_VERSION });
}

function start() {
  figma.showUI(__html__, { width: 300, height: 232, themeColors: true });
  figma.ui.onmessage = function (message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'ready') {
      info();
      // The key of the bridge is kept by Figma on this computer, for this plugin only.
      figma.clientStorage.getAsync('bridge').then(
        function (kept) {
          figma.ui.postMessage({ type: 'settings', key: (kept && kept.key) || '' });
        },
        function () {
          figma.ui.postMessage({ type: 'settings', key: '' });
        }
      );
    } else if (message.type === 'settings') {
      figma.clientStorage.setAsync('bridge', { key: String(message.key || '') });
    } else if (message.type === 'command') {
      var command = COMMANDS[message.command];
      var answer = function (ok, body) {
        figma.ui.postMessage(ok ? { type: 'result', id: message.id, ok: true, result: body } : { type: 'result', id: message.id, ok: false, error: body });
      };
      if (!command) {
        answer(false, 'Unknown command: ' + message.command);
        return;
      }
      Promise.resolve()
        .then(function () {
          return command(message.params || {});
        })
        .then(
          function (result) {
            endStep(message.command);
            answer(true, result);
          },
          function (error) {
            // What a script changed before it failed is one step too, so the user can take it back at once.
            endStep(message.command);
            answer(false, String((error && error.message) || error));
          }
        );
    }
  };
  figma.on('currentpagechange', info);
}

// Tests load this file with a stand-in for `figma` and reach the commands here; in Figma the plugin just starts.
if (typeof __FIGMA_BRIDGE_TEST__ !== 'undefined') __FIGMA_BRIDGE_TEST__.commands = { status: status, tree: tree, find: find, audit: audit, run: run, show: show, screenshot: screenshot, placeImage: placeImage, endStep: endStep, auditText: auditText, plain: plain };
else start();
