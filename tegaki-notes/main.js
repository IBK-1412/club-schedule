'use strict';

const obsidian = require('obsidian');
const {
  Plugin, TextFileView, PluginSettingTab, Setting, Notice, Menu, Scope, TFolder, TFile, FuzzySuggestModal, Modal, Component, MarkdownView, setIcon, normalizePath,
} = obsidian;

const VIEW_TYPE = 'tegaki-view';
const EXT = 'tegaki';
const PAGE_W = 1000; // page units; every stroke coordinate and width is in these
const PAGE_H = 1414;
const MAX_BACKING = 2800; // canvas width cap in device pixels (iPad canvas memory limit)
const MIN_ZOOM = 1; // the page never gets smaller than the width (or, turning pages, the height) of the view
const MAX_ZOOM = 5;
const NIB_ANGLE = -Math.PI / 4; // direction in which a flat nib draws its thinnest line
const MARKER_ALPHA = 0.38;
const TAU = Math.PI * 2;
// "Yu Gothic UI" is left out: its kana are narrower than one font size.
const TEXT_FONT = '"Hiragino Sans", "Yu Gothic", "Meiryo", "Noto Sans CJK JP", sans-serif';
const TEXT_LINE = 1.4; // line height of typed text, in font sizes
const TEXT_MARGIN = 40; // a new text box ends this far from the right edge of the page, in page units
const STABILIZE = 0.5; // share of the way the line moves towards the pen with each input point

const BASIC_COLORS = [
  '#1a1a1a', '#5f6368', '#1d4ed8', '#0ea5e9', '#15803d', '#84cc16',
  '#eab308', '#f97316', '#dc2626', '#db2777', '#7c3aed', '#92400e',
];

const TEMPLATES = { blank: '無地', ruled: '罫線', grid: '方眼', dots: 'ドット' };
const SCROLL_DIRS = { vertical: '縦にスクロール', horizontal: '横にめくる（1ページずつ）' };

const PENS = ['ball', 'fountain', 'marker'];
const TOOLS = {
  ball: { name: 'ボールペン', icons: ['pen-line', 'pencil'], min: 1, max: 12 },
  fountain: { name: '万年筆', icons: ['pen-tool', 'pencil'], min: 2, max: 20 },
  marker: { name: '蛍光ペン', icons: ['highlighter', 'pencil'], min: 8, max: 60 },
  eraser: { name: '消しゴム', icons: ['eraser'] },
  lasso: { name: '投げ縄選択（囲んで移動・拡大縮小・削除。もう一度押すと、選ぶ対象を切り替え）', icons: ['lasso-select', 'lasso', 'mouse-pointer-2'] },
  text: { name: '文字入力', icons: ['type', 'text-cursor-input'] },
  crop: { name: '範囲選択（四角で囲んだ範囲をノートに埋め込む。何も書いていない所も選べます）', icons: ['crop', 'square-dashed', 'scan'] },
};

const ERASER_MODES = {
  precise: { name: '正確', hint: '小さな消しゴムで、触れた部分だけを細かく消します。', min: 2, max: 24 },
  normal: { name: '普通', hint: '触れた部分を消します。', min: 8, max: 80 },
  stroke: { name: 'ストローク', hint: '触れた線を、一筆ぶん丸ごと消します。', min: 8, max: 80 },
};

const FOLDER_MODES = {
  current: '今開いているファイルと同じフォルダー',
  folder: '既定のフォルダー（下で指定）',
  obsidian: 'Obsidian の「新規ノートの作成場所」に従う',
};

const DEFAULT_SETTINGS = {
  tool: 'fountain',
  lastPen: 'fountain', // the tool the color button applies to while the eraser is selected
  tools: {
    ball: { color: '#1a1a1a', width: 3, sharp: 0, sens: 0, round: 100, bleed: false },
    fountain: { color: '#1d4ed8', width: 5, sharp: 60, sens: 60, round: 50, bleed: true },
    marker: { color: '#eab308', width: 22, sharp: 0, sens: 0, round: 100, bleed: false, autoShape: false },
    eraser: { mode: 'normal', precise: 6, normal: 24, stroke: 24 },
    text: { color: '#1a1a1a', size: 28 },
    lasso: { ink: true, text: true, image: true }, // what the lasso picks up
  },
  customColors: [],
  fingerDraw: false,
  shapeAssist: false, // correct every stroke on pen up
  holdToSnap: true, // correct a stroke when the pen is held still at its end
  holdMs: 550,
  textChars: 20, // width of a new text box, in full-width characters of its font size
  template: 'ruled',
  scrollDir: 'vertical',
  folderMode: 'current', // where a new note goes: 'current' (beside the open file), 'folder' (the folder below), 'obsidian' (Obsidian's own setting)
  folder: '',
  insertMode: 'embed', // 'embed': ![[note.tegaki]] shown live in the note, like a PDF; 'image': a PNG snapshot
  shapeDebug: false, // tell why a stroke was not corrected
  contextMenu: true, // show the insert items in the editor's right-click menu
  embedHeight: 520, // height of an embedded handwriting note, in px; its pages scroll inside
  insertWidth: 500, // display width of an inserted image in the note, in px (0: the note's own size)
  insertTrim: true, // crop an inserted page to what was written
  insertTransparent: false, // leave out the paper
  markdownText: true, // draw text boxes with their Markdown (headings, lists, **bold** ...)
  relinkPages: true, // after the pages are reordered, links to a page (#page=N) follow it
};

// ---------------------------------------------------------------------------
// Helpers

/** A folder path as typed in the settings, cleaned: forward slashes, no leading or trailing slash. */
function normalizeFolder(path) {
  const p = String(path || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return p ? normalizePath(p) : '';
}
// ---------------------------------------------------------------------------

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function h(parent, tag, cls, text) {
  const el = parent.ownerDocument.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  parent.appendChild(el);
  return el;
}

/** Tries each icon name until one renders; icon ids differ between Obsidian versions. */
function safeIcon(el, names) {
  for (const name of [].concat(names)) {
    setIcon(el, name);
    if (el.firstChild) return;
  }
}

function errorMessage(err) {
  return String(err && err.message ? err.message : err);
}

// ---------------------------------------------------------------------------
// Document: { pages: [{ id, bg, strokes: [stroke], texts: [text], images: [image] }] }
// id: a short random name of the page, so that a page is still known after the pages were reordered
//   (on another device too). Files from before 1.10.10 have none; their pages get one when read.
// stroke: { t: tool, c: color, w: width, f: nib options, s: corrected shape, k: baked, pts: [x, y, p, ...] }
//   p is the pen pressure, or for a baked stroke (one cut by the eraser) the half-width at that point.
// text: { x, y, s: font size, c: color, t: text }
// image: { p: path of the image file in the vault, x, y, w, h }
// ---------------------------------------------------------------------------

function newPageId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function newPage(bg) {
  return { id: newPageId(), bg: TEMPLATES[bg] ? bg : 'blank', strokes: [], texts: [], images: [] };
}

/** A nib that draws a plain line of constant width. */
function isPlain(f) {
  return !f || (f.sharp === 0 && f.sens === 0 && f.round === 100 && !f.bleed);
}

function encodeStroke(st) {
  if (st._enc) return st._enc;
  const p = new Array(st.pts.length);
  for (let i = 0; i < st.pts.length; i += 3) {
    p[i] = Math.round(st.pts[i] * 10);
    p[i + 1] = Math.round(st.pts[i + 1] * 10);
    p[i + 2] = Math.round(st.pts[i + 2] * 100);
  }
  const out = { t: st.t, c: st.c, w: st.w, p };
  if (st.f) out.f = [st.f.sharp, st.f.sens, st.f.round, st.f.bleed ? 1 : 0];
  if (st.s) out.s = 1;
  if (st.k) out.k = 1;
  st._enc = out;
  return out;
}

function decodeStroke(raw) {
  if (!raw || !Array.isArray(raw.p) || raw.p.length < 3) return null;
  const n = Math.floor(raw.p.length / 3) * 3;
  const pts = new Array(n);
  for (let i = 0; i < n; i += 3) {
    pts[i] = raw.p[i] / 10;
    pts[i + 1] = raw.p[i + 1] / 10;
    pts[i + 2] = raw.p[i + 2] / 100;
  }
  if (pts.some((v) => !Number.isFinite(v))) return null;
  const st = {
    t: raw.t === 'ball' || raw.t === 'marker' ? raw.t : 'fountain',
    c: typeof raw.c === 'string' ? raw.c : '#1a1a1a',
    w: Number(raw.w) > 0 ? Number(raw.w) : 4,
    s: !!raw.s,
    k: !!raw.k,
    pts,
  };
  const opt = (v, d) => (Number.isFinite(Number(v)) ? clamp(Number(v), 0, 100) : d);
  if (Array.isArray(raw.f)) {
    st.f = { sharp: opt(raw.f[0], 0), sens: opt(raw.f[1], 0), round: opt(raw.f[2], 100), bleed: !!raw.f[3] };
  } else if (st.t === 'fountain' && !st.k) {
    st.f = { sharp: 60, sens: 60, round: 50, bleed: false };
  }
  return st;
}

function decodeText(raw) {
  if (!raw || typeof raw.t !== 'string' || !raw.t) return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const out = { x, y, s: Number(raw.s) > 0 ? Number(raw.s) : 28, c: typeof raw.c === 'string' ? raw.c : '#1a1a1a', t: raw.t };
  if (Number(raw.w) > 0) out.w = Number(raw.w); // box width; older texts have none and do not wrap
  return out;
}

function decodeImage(raw) {
  if (!raw || typeof raw.p !== 'string' || !raw.p) return null;
  const v = [raw.x, raw.y, raw.w, raw.h].map(Number);
  if (v.some((n) => !Number.isFinite(n)) || v[2] <= 0 || v[3] <= 0) return null;
  return { p: raw.p, x: v[0], y: v[1], w: v[2], h: v[3] };
}

function serializeDoc(doc, textsOf, noId) {
  return JSON.stringify({
    version: 1,
    pages: doc.pages.map((pg) => {
      const out = noId || !pg.id ? {} : { id: pg.id };
      out.bg = pg.bg;
      out.strokes = pg.strokes.map(encodeStroke);
      const texts = textsOf ? textsOf(pg) : pg.texts;
      if (texts.length) {
        out.texts = texts.map((tx) => {
          const o = { x: Math.round(tx.x * 10) / 10, y: Math.round(tx.y * 10) / 10, s: tx.s, c: tx.c, t: tx.t };
          if (tx.w > 0) o.w = Math.round(tx.w * 10) / 10;
          return o;
        });
      }
      if (pg.images && pg.images.length) {
        out.images = pg.images.map((im) => ({
          p: im.p, x: Math.round(im.x * 10) / 10, y: Math.round(im.y * 10) / 10, w: Math.round(im.w * 10) / 10, h: Math.round(im.h * 10) / 10,
        }));
      }
      return out;
    }),
  });
}

/** Throws when `text` is not a handwriting document, so a damaged file is never overwritten. */
function parseDoc(text, template) {
  if (!text.trim()) return { pages: [newPage(template)] };
  const raw = JSON.parse(text);
  if (!raw || !Array.isArray(raw.pages)) throw new Error('pages がありません');
  const pages = raw.pages.map(decodePage);
  if (!pages.length) pages.push(newPage(template));
  return { pages };
}

function decodePage(pg) {
  return {
    id: pg && typeof pg.id === 'string' && pg.id ? pg.id : newPageId(),
    bg: pg && TEMPLATES[pg.bg] ? pg.bg : 'blank',
    strokes: (pg && Array.isArray(pg.strokes) ? pg.strokes : []).map(decodeStroke).filter(Boolean),
    texts: (pg && Array.isArray(pg.texts) ? pg.texts : []).map(decodeText).filter(Boolean),
    images: (pg && Array.isArray(pg.images) ? pg.images : []).map(decodeImage).filter(Boolean),
  };
}

/**
 * Gives the strokes of `pg` that are the same as one in `old` the object from `old`, so that what was
 * worked out for drawing them (samples, outline, bounds) is not worked out again.
 */
function reuseStrokes(pg, old) {
  if (!old || !old.strokes.length || !pg.strokes.length) return;
  const byKey = new Map();
  for (const st of old.strokes) byKey.set(JSON.stringify(encodeStroke(st)), st);
  pg.strokes = pg.strokes.map((st) => {
    const key = JSON.stringify(encodeStroke(st));
    const same = byKey.get(key);
    if (!same) return st;
    byKey.delete(key);
    return same;
  });
}

/** Two boxes [x0, y0, x1, y1] overlap. */
function boxesMeet(a, b) {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

function unionBox(a, b) {
  if (!a) return b.slice();
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

/** The area a stroke covers on its page, with room for its width. */
function strokeArea(st) {
  const bb = bboxOf(st);
  const pad = st.w * 2 + 4;
  return [bb[0] - pad, bb[1] - pad, bb[2] + pad, bb[3] + pad];
}

/** A page as it is saved (without its id), to tell whether two pages hold the same. */
function pageKey(pg) {
  return serializeDoc({ pages: [pg] }, null, true);
}

/**
 * The page of `pages` that is `pg`: the one with its id; when no page of `local` is found by id at
 * all (the ids were made separately on two devices, or an older version saved the file), the one
 * at the same place.
 */
function matchPages(pages, local) {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const anyId = local.some((p) => byId.has(p.id));
  return local.map((lp, i) => (anyId ? byId.get(lp.id) || null : pages[i] || null));
}

/**
 * Adds to `doc` what `local` has and `doc` does not (strokes, text, images), page by page.
 * Used when the file changes on another device while this one has unsaved strokes: nothing is lost.
 * Returns true when something was added.
 */
function mergeDocs(doc, local) {
  let added = false;
  const match = matchPages(doc.pages, local.pages);
  local.pages.forEach((lp, i) => {
    const rp = match[i];
    if (!rp) {
      // A page only here (added here, or reordered so that it is not found): kept, near where it was.
      doc.pages.splice(Math.min(i, doc.pages.length), 0, lp);
      added = true;
      return;
    }
    const merge = (key, mine, theirs) => {
      const have = new Set(theirs.map(key));
      const extra = mine.filter((x) => !have.has(key(x)));
      if (extra.length) added = true;
      return theirs.concat(extra);
    };
    rp.strokes = merge((st) => JSON.stringify(encodeStroke(st)), lp.strokes, rp.strokes);
    rp.texts = merge((tx) => `${Math.round(tx.x * 10)},${Math.round(tx.y * 10)},${tx.t}`, lp.texts, rp.texts);
    rp.images = merge((im) => `${im.p},${Math.round(im.x * 10)},${Math.round(im.y * 10)}`, lp.images || [], rp.images || []);
  });
  return added;
}

// ---------------------------------------------------------------------------
// Stroke geometry
// ---------------------------------------------------------------------------

function bboxOf(st) {
  if (st._bb) return st._bb;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < st.pts.length; i += 3) {
    x0 = Math.min(x0, st.pts[i]);
    x1 = Math.max(x1, st.pts[i]);
    y0 = Math.min(y0, st.pts[i + 1]);
    y1 = Math.max(y1, st.pts[i + 1]);
  }
  st._bb = [x0, y0, x1, y1];
  return st._bb;
}

function nearBox(st, x, y, reach) {
  const bb = bboxOf(st);
  return x >= bb[0] - reach && x <= bb[2] + reach && y >= bb[1] - reach && y <= bb[3] + reach;
}

/** True when the circle (x, y, r) touches the stroke. */
function hitStroke(st, x, y, r) {
  const reach = r + st.w / 2;
  if (!nearBox(st, x, y, reach)) return false;
  const p = st.pts;
  const rr = reach * reach;
  if (p.length === 3) return (p[0] - x) ** 2 + (p[1] - y) ** 2 <= rr;
  for (let i = 3; i < p.length; i += 3) {
    const ax = p[i - 3];
    const ay = p[i - 2];
    const dx = p[i] - ax;
    const dy = p[i + 1] - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? clamp(((x - ax) * dx + (y - ay) * dy) / len2, 0, 1) : 0;
    if ((ax + dx * t - x) ** 2 + (ay + dy * t - y) ** 2 <= rr) return true;
  }
  return false;
}

/**
 * Points along the stroke, smoothed with quadratic curves through the midpoints of the input.
 * `ds` is the spacing of the input points around each sample: the pen was slow where it is small.
 */
function buildSamples(st) {
  const p = st.pts;
  const n = p.length / 3;
  const xs = [];
  const ys = [];
  const ps = [];
  const ds = [];
  const push = (x, y, pr, d) => {
    xs.push(x);
    ys.push(y);
    ps.push(pr);
    ds.push(d);
  };
  const spacing = (i) => {
    const a = clamp(i, 1, n - 1);
    return n > 1 ? Math.hypot(p[a * 3] - p[a * 3 - 3], p[a * 3 + 1] - p[a * 3 - 2]) : 0;
  };
  if (st.k) {
    for (let i = 0; i < n; i++) push(p[i * 3], p[i * 3 + 1], 0.5, 0);
    return { xs, ys, ps, ds, rs: ps.map((_, i) => p[i * 3 + 2]) };
  }
  if (st.s || n < 3) {
    for (let i = 0; i < n; i++) push(p[i * 3], p[i * 3 + 1], p[i * 3 + 2], spacing(i));
    return { xs, ys, ps, ds };
  }
  let px = p[0];
  let py = p[1];
  let pp = p[2];
  push(px, py, pp, spacing(1));
  for (let i = 1; i < n - 1; i++) {
    const cx = p[i * 3];
    const cy = p[i * 3 + 1];
    const cp = p[i * 3 + 2];
    const nx = (cx + p[i * 3 + 3]) / 2;
    const ny = (cy + p[i * 3 + 4]) / 2;
    const np = (cp + p[i * 3 + 5]) / 2;
    const len = Math.hypot(cx - px, cy - py) + Math.hypot(nx - cx, ny - cy);
    const steps = clamp(Math.ceil(len / 2), 1, 12);
    const d = (spacing(i) + spacing(i + 1)) / 2;
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      const a = (1 - t) * (1 - t);
      const b = 2 * t * (1 - t);
      const c = t * t;
      push(a * px + b * cx + c * nx, a * py + b * cy + c * ny, a * pp + b * cp + c * np, d);
    }
    px = nx;
    py = ny;
    pp = np;
  }
  push(p[(n - 1) * 3], p[(n - 1) * 3 + 1], p[(n - 1) * 3 + 2], spacing(n - 1));
  return { xs, ys, ps, ds };
}

/**
 * Half-width of a stroke at every sample.
 *   sens  (筆圧感度): how far pressure moves the width away from the nominal one
 *   round (ペン先の丸み): 100 is a round nib; lower is a flat nib whose width follows the stroke direction
 *   sharp (ペン先のシャープさ): how far the stroke thins out towards both of its ends
 *   bleed (滲み): ink pools where the pen slows down
 */
function strokeRadii(st, sm) {
  const { xs, ys, ps, ds } = sm;
  const n = xs.length;
  const sharp = st.f.sharp / 100;
  const sens = st.f.sens / 100;
  const round = st.f.round / 100;
  const base = st.w / 2;

  const arc = new Array(n);
  arc[0] = 0;
  for (let i = 1; i < n; i++) arc[i] = arc[i - 1] + Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]);
  const total = arc[n - 1];
  // Short strokes keep a middle part of full width instead of being all taper.
  const taper = Math.min(total * 0.35, st.w * (2 + 8 * sharp));
  // Everything below is measured over this stretch of the line rather than point by point, so
  // that small, slow handwriting does not turn every tremor into a change of width.
  const span = Math.max(3, st.w * 0.75);

  // Typical spacing of the input points, to tell where the pen was slower than usual.
  let median = 0;
  if (st.f.bleed && st.pts.length >= 12) {
    const gaps = [];
    for (let i = 3; i < st.pts.length; i += 3) gaps.push(Math.hypot(st.pts[i] - st.pts[i - 3], st.pts[i + 1] - st.pts[i - 2]));
    gaps.sort((a, b) => a - b);
    median = gaps[gaps.length >> 1];
  }

  const body = new Array(n);
  let pressure = ps[0];
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < n; i++) {
    while (arc[i] - arc[lo] > span) lo++;
    while (hi < n - 1 && arc[hi + 1] - arc[i] <= span) hi++;
    if (hi < i) hi = i;

    if (i > 0) pressure += (ps[i] - pressure) * (1 - Math.exp(-(arc[i] - arc[i - 1]) / span));
    const byPressure = 1 + sens * (0.35 + 1.3 * Math.pow(clamp(pressure, 0, 1), 0.6) - 1);

    let byDirection = 1;
    if (round < 1) {
      const a = Math.max(0, Math.min(lo, i - 1));
      const b = Math.min(n - 1, Math.max(hi, i + 1));
      const dx = xs[b] - xs[a];
      const dy = ys[b] - ys[a];
      if (dx || dy) byDirection = round + (1 - round) * Math.abs(Math.sin(Math.atan2(dy, dx) - NIB_ANGLE));
    }

    const byPool = median > 0 ? 1 + 0.25 * clamp(1 - ds[i] / (0.45 * median), 0, 1) : 1;
    body[i] = base * byPressure * Math.max(byDirection, 0.16) * byPool;
  }

  // Average the width over the same stretch, then thin the ends.
  const sum = new Array(n + 1);
  sum[0] = 0;
  for (let i = 0; i < n; i++) sum[i + 1] = sum[i] + body[i];
  const rs = new Array(n);
  lo = 0;
  hi = 0;
  for (let i = 0; i < n; i++) {
    while (arc[i] - arc[lo] > span) lo++;
    while (hi < n - 1 && arc[hi + 1] - arc[i] <= span) hi++;
    if (hi < i) hi = i;
    let byTaper = 1;
    if (sharp > 0 && taper > 0) {
      const d = Math.min(arc[i], total - arc[i]);
      if (d < taper) byTaper = 1 - sharp * (1 - Math.sin((d / taper) * Math.PI / 2));
    }
    rs[i] = Math.max(0.25, ((sum[hi + 1] - sum[lo]) / (hi + 1 - lo)) * byTaper);
  }
  return rs;
}

function lineWidthOf(st) {
  return st.t === 'fountain' ? st.w * 0.7 : st.w;
}

/** Samples of a stroke, with `rs` (half-widths) when it is drawn as a filled outline. */
function samplesOf(st, live) {
  if (!live && st._sm) return st._sm;
  const sm = buildSamples(st);
  if (!st.k && !st.s && !isPlain(st.f)) sm.rs = strokeRadii(st, sm);
  if (!live) st._sm = sm;
  return sm;
}

/**
 * The stroke as closely spaced points that carry their own half-width. The eraser cuts this form,
 * so that the remaining pieces keep the look they had as part of the whole stroke.
 */
function bakeStroke(st) {
  if (st.k) return st.pts;
  if (st._bk) return st._bk;
  const sm = samplesOf(st, false);
  const flat = lineWidthOf(st) / 2;
  const out = [];
  for (let i = 0; i < sm.xs.length; i++) {
    const r = sm.rs ? sm.rs[i] : flat;
    if (i > 0) {
      const px = sm.xs[i - 1];
      const py = sm.ys[i - 1];
      const pr = sm.rs ? sm.rs[i - 1] : flat;
      const steps = Math.ceil(Math.hypot(sm.xs[i] - px, sm.ys[i] - py) / 2);
      for (let k = 1; k < steps; k++) {
        const t = k / steps;
        out.push(px + (sm.xs[i] - px) * t, py + (sm.ys[i] - py) * t, pr + (r - pr) * t);
      }
    }
    out.push(sm.xs[i], sm.ys[i], r);
  }
  st._bk = out;
  return out;
}

/**
 * Removes the part of the stroke under the eraser circle. Returns the remaining pieces, or null
 * when the eraser does not touch the stroke.
 */
function cutStroke(st, x, y, r) {
  if (!nearBox(st, x, y, r + st.w * 1.5)) return null;
  const p = bakeStroke(st);
  const n = p.length / 3;
  const out = new Array(n); // distance outside the erased area; negative is inside
  let touched = false;
  for (let i = 0; i < n; i++) {
    out[i] = Math.hypot(p[i * 3] - x, p[i * 3 + 1] - y) - (r + p[i * 3 + 2]);
    if (out[i] < 0) touched = true;
  }
  if (!touched) return null;
  const pieces = [];
  let cur = [];
  const flush = () => {
    if (cur.length >= 6) pieces.push(cur);
    cur = [];
  };
  for (let i = 0; i < n; i++) {
    if (i > 0 && (out[i - 1] < 0) !== (out[i] < 0)) {
      const t = out[i - 1] / (out[i - 1] - out[i]);
      const edge = [0, 1, 2].map((k) => p[i * 3 - 3 + k] + (p[i * 3 + k] - p[i * 3 - 3 + k]) * t);
      if (out[i - 1] < 0) {
        cur = edge;
      } else {
        cur.push(...edge);
        flush();
      }
    }
    if (out[i] >= 0) cur.push(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
  }
  flush();
  return pieces.map((pts) => {
    const piece = { t: st.t, c: st.c, w: st.w, s: false, k: true, pts };
    if (st.f && st.f.bleed) piece.f = { sharp: 0, sens: 0, round: 100, bleed: true };
    return piece;
  });
}

// ---------------------------------------------------------------------------
// Drawing (the context is already scaled to page units)
// ---------------------------------------------------------------------------

function drawPaper(ctx, bg) {
  const gap = 40;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, PAGE_W, PAGE_H);
  ctx.strokeStyle = '#c8d3e3';
  ctx.lineWidth = 1;
  ctx.beginPath();
  if (bg === 'ruled') {
    for (let y = 120; y < PAGE_H - gap; y += gap) {
      ctx.moveTo(0, y);
      ctx.lineTo(PAGE_W, y);
    }
  } else if (bg === 'grid') {
    for (let y = gap; y < PAGE_H; y += gap) {
      ctx.moveTo(0, y);
      ctx.lineTo(PAGE_W, y);
    }
    for (let x = gap; x < PAGE_W; x += gap) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, PAGE_H);
    }
  }
  ctx.stroke();
  if (bg === 'dots') {
    ctx.fillStyle = '#aab6c8';
    for (let y = gap; y < PAGE_H; y += gap) {
      for (let x = gap; x < PAGE_W; x += gap) ctx.fillRect(x - 1.5, y - 1.5, 3, 3);
    }
  }
}

/** Outline of a variable-width stroke: one subpath per sample and per segment, all wound the same way. */
function traceOutline(ctx, xs, ys, rs, grow) {
  const n = xs.length;
  ctx.beginPath();
  for (let i = 0; i < n; i++) {
    const r = rs[i] + grow;
    ctx.moveTo(xs[i] + r, ys[i]);
    ctx.arc(xs[i], ys[i], r, 0, TAU, true);
    if (i === 0) continue;
    const dx = xs[i] - xs[i - 1];
    const dy = ys[i] - ys[i - 1];
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const q = rs[i - 1] + grow;
    const nx = -dy / len;
    const ny = dx / len;
    ctx.moveTo(xs[i - 1] + nx * q, ys[i - 1] + ny * q);
    ctx.lineTo(xs[i] + nx * r, ys[i] + ny * r);
    ctx.lineTo(xs[i] - nx * r, ys[i] - ny * r);
    ctx.lineTo(xs[i - 1] - nx * q, ys[i - 1] - ny * q);
    ctx.closePath();
  }
}

/** `live` strokes are still being drawn: nothing about them is cached. */
function drawStroke(ctx, st, live) {
  const sm = samplesOf(st, live);
  const { xs, ys, rs } = sm;
  const n = xs.length;
  if (!n) return;
  ctx.save();
  const alpha = st.t === 'marker' ? MARKER_ALPHA : 1;
  if (st.t === 'marker' && !live) ctx.globalCompositeOperation = 'multiply';
  if (rs) {
    ctx.fillStyle = st.c;
    if (st.f && st.f.bleed) {
      // Ink soaking into the paper: two faint, slightly wider copies under the line.
      const grow = 0.5 + 0.14 * st.w;
      ctx.globalAlpha = alpha * 0.13;
      traceOutline(ctx, xs, ys, rs, grow);
      ctx.fill();
      ctx.globalAlpha = alpha * 0.22;
      traceOutline(ctx, xs, ys, rs, grow / 2);
      ctx.fill();
    }
    ctx.globalAlpha = alpha;
    traceOutline(ctx, xs, ys, rs, 0);
    ctx.fill();
  } else {
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = st.c;
    ctx.lineWidth = lineWidthOf(st);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(xs[0], ys[0]);
    for (let i = 1; i < n; i++) ctx.lineTo(xs[i], ys[i]);
    if (n === 1) ctx.lineTo(xs[0] + 0.01, ys[0]);
    ctx.stroke();
  }
  ctx.restore();
}

// Typed text is laid out the same on every device: each character takes a fixed width (a full-width
// character one font size, latin letters the widths of a common sans-serif), whatever font the device
// has. Lines then wrap at the same place everywhere and the text sits on the same spot over the ink.

/** Widths of the printable ASCII characters (U+0020 to U+007E), in thousandths of the font size. */
const ASCII_ADV = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

/** True for characters a Japanese font draws one font size wide. */
function isWide(cp) {
  return (cp >= 0x1100 && cp <= 0x115f)
    || cp === 0xa7 || cp === 0xb0 || cp === 0xb1 || cp === 0xb4 || cp === 0xb6 || cp === 0xd7 || cp === 0xf7
    || (cp >= 0x2010 && cp <= 0x203b && cp !== 0x2011)
    || (cp >= 0x2100 && cp <= 0x2bff)
    || (cp >= 0x2e80 && cp <= 0xa4cf)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xe000 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe6f)
    || (cp >= 0xff00 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x1f000 && cp <= 0x1faff)
    || (cp >= 0x20000 && cp <= 0x3fffd);
}

/** Width of one character, in font sizes. */
function charAdvance(ch) {
  const cp = ch.codePointAt(0);
  if (cp >= 0x20 && cp <= 0x7e) return ASCII_ADV[cp - 0x20] / 1000;
  if (cp === 0x09) return 2;
  if (cp < 0x20 || (cp >= 0x300 && cp <= 0x36f) || cp === 0x200b || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  if (isWide(cp)) return 1;
  // Halfwidth katakana and the like.
  if (cp >= 0xff61 && cp <= 0xffdc) return 0.5;
  return 0.6;
}

/** Width of `text` (one line), in font sizes. */
function runAdvance(text) {
  let w = 0;
  for (const ch of text) w += charAdvance(ch);
  return w;
}

const glyphWidths = new Map(); // character -> width the device's font draws it at size 100

function glyphWidth(ch) {
  let w = glyphWidths.get(ch);
  if (w === undefined) {
    w = measurer(100).measureText(ch).width / 100;
    if (glyphWidths.size > 5000) glyphWidths.clear();
    glyphWidths.set(ch, w);
  }
  return w;
}

let measureCtx = null;

function measurer(size) {
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
  measureCtx.font = `${size}px ${TEXT_FONT}`;
  return measureCtx;
}

/** Width of the longest line of `text` at font size `size`, in page units. */
function textWidth(text, size) {
  return text.split('\n').reduce((w, line) => Math.max(w, runAdvance(line) * size), 0);
}

const wrapCache = new Map();
const NO_LINE_START = new Set(Array.from('、。，．,.)）]］｝」』】〕〉》!！?？:：;；・…‥ゝゞ々'));
const NO_LINE_END = new Set(Array.from('(（[［｛「『【〔〈《'));

/** The lines `text` is drawn in: wrapped to `width` when the text has a box width, as typed otherwise. */
function textLines(text, size, width) {
  if (!(width > 0)) return text.split('\n');
  const key = `${size}|${width}|${text}`;
  const hit = wrapCache.get(key);
  if (hit) return hit;
  const out = [];
  const limit = width / size;
  for (const para of text.split('\n')) {
    const chars = Array.from(para);
    let line = '';
    let lineW = 0;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      const adv = charAdvance(ch);
      // A tiny allowance, so that a box exactly n characters wide holds n characters.
      if (!line || /\s/.test(ch) || lineW + adv <= limit + 1e-6) {
        line += ch; // spaces hang past the edge, as in the text box
        lineW += adv;
        continue;
      }
      // A latin word moves to the next line whole, unless it fills a line on its own.
      let cut = line.length;
      if (/[\x21-\x7e]/.test(ch) && /[\x21-\x7e]$/.test(line)) {
        const sp = line.search(/\s[^\s]*$/);
        if (sp >= 0) cut = sp + 1;
      } else {
        // Japanese line breaking, as the text box does it: 、。」 and the like do not begin a line
        // (the character before goes along with them), and 「（ do not end one.
        const prev = Array.from(line);
        let keep = prev.length;
        if (NO_LINE_START.has(ch) && keep > 1) keep--;
        while (keep > 1 && NO_LINE_END.has(prev[keep - 1])) keep--;
        if (keep < prev.length) cut = prev.slice(0, keep).join('').length;
      }
      out.push(line.slice(0, cut));
      line = line.slice(cut) + ch;
      lineW = runAdvance(line);
    }
    out.push(line);
  }
  if (wrapCache.size > 500) wrapCache.clear();
  wrapCache.set(key, out);
  return out;
}

function textBox(tx) {
  const lay = textLayout(tx.t, tx.s, tx.w);
  return { w: tx.w > 0 ? tx.w : Math.max(tx.s, lay.w), h: lay.h };
}

// ---------------------------------------------------------------------------
// Markdown in text boxes
// ---------------------------------------------------------------------------
// A text box can be written in Markdown: headings, lists, check boxes, quotes, rules, code, and
// **bold**, *italic*, ~~strike~~, ==highlight==, `code` and links. The marks are hidden on the page
// (they show while the box is edited). Turned off in the settings, the text is drawn as typed.

let markdownText = true;

const MD_B = 1;
const MD_I = 2;
const MD_S = 4;
const MD_C = 8;
const MD_H = 16;
const MD_L = 32;
const TEXT_SIZES = [10, 12, 14, 16, 18, 20, 24, 28, 32, 36, 40, 48, 56, 64, 72, 84, 96, 120];
const HEADING_SCALE = [1.6, 1.4, 1.2, 1.1, 1.05, 1];

/** Inline marks of one line: the text as drawn and the style flags of each of its UTF-16 units. */
function parseInline(src, base) {
  let text = '';
  const styles = [];
  const baseFlags = base || 0;
  let on = 0; // marks opened in this line
  let flags = baseFlags;
  const push = (s, f) => {
    text += s;
    for (let k = 0; k < s.length; k++) styles.push(f);
  };
  const pairs = [['**', MD_B], ['__', MD_B], ['~~', MD_S], ['==', MD_H]];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < src.length && /[!-/:-@[-`{-~]/.test(src[i + 1])) {
      push(src[i + 1], flags);
      i += 2;
      continue;
    }
    if (ch === '`') {
      const end = src.indexOf('`', i + 1);
      if (end > i + 1) {
        push(src.slice(i + 1, end), flags | MD_C);
        i = end + 1;
        continue;
      }
    }
    if (ch === '[' && src[i + 1] === '[') {
      const end = src.indexOf(']]', i + 2);
      if (end > i + 2) {
        const inner = src.slice(i + 2, end);
        const bar = inner.indexOf('|');
        push(bar >= 0 ? inner.slice(bar + 1) : inner.replace(/#\^?/, ' > '), flags | MD_L);
        i = end + 2;
        continue;
      }
    }
    if (ch === '[') {
      const m = /^\[([^\]\n]+)\]\(([^)\s]+)\)/.exec(src.slice(i));
      if (m) {
        const inner = parseInline(m[1], flags | MD_L);
        text += inner.text;
        styles.push(...inner.styles);
        i += m[0].length;
        continue;
      }
    }
    let matched = false;
    for (const [mark, f] of pairs) {
      if (!src.startsWith(mark, i)) continue;
      if (on & f) {
        on &= ~f;
        flags = baseFlags | on;
        i += mark.length;
        matched = true;
      } else if (src.indexOf(mark, i + mark.length) > i + mark.length && !/\s/.test(src[i + mark.length] || ' ')) {
        on |= f;
        flags = baseFlags | on;
        i += mark.length;
        matched = true;
      }
      break;
    }
    if (matched) continue;
    if (ch === '*' && src[i + 1] !== '*') {
      if (on & MD_I) {
        on &= ~MD_I;
        flags = baseFlags | on;
        i++;
        continue;
      }
      const end = src.indexOf('*', i + 1);
      if (end > i + 1 && !/\s/.test(src[i + 1])) {
        on |= MD_I;
        flags = baseFlags | on;
        i++;
        continue;
      }
    }
    if (ch === '_' && !(flags & MD_I) && (i === 0 || /[\s(（「]/.test(src[i - 1]))) {
      const m = /^_([^_\s][^_]*)_(?![0-9A-Za-z])/.exec(src.slice(i));
      if (m) {
        const inner = parseInline(m[1], flags | MD_I);
        text += inner.text;
        styles.push(...inner.styles);
        i += m[0].length;
        continue;
      }
    }
    push(ch, flags);
    i++;
  }
  return { text, styles };
}

/** Wraps one paragraph to `limit` font sizes, as textLines does. */
function wrapPara(para, limit) {
  const out = [];
  const chars = Array.from(para);
  let line = '';
  let lineW = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const adv = charAdvance(ch);
    if (!line || /\s/.test(ch) || lineW + adv <= limit + 1e-6) {
      line += ch;
      lineW += adv;
      continue;
    }
    let cut = line.length;
    if (/[\x21-\x7e]/.test(ch) && /[\x21-\x7e]$/.test(line)) {
      const sp = line.search(/\s[^\s]*$/);
      if (sp >= 0) cut = sp + 1;
    } else {
      const prev = Array.from(line);
      let keep = prev.length;
      if (NO_LINE_START.has(ch) && keep > 1) keep--;
      while (keep > 1 && NO_LINE_END.has(prev[keep - 1])) keep--;
      if (keep < prev.length) cut = prev.slice(0, keep).join('').length;
    }
    out.push(line.slice(0, cut));
    line = line.slice(cut) + ch;
    lineW = runAdvance(line);
  }
  out.push(line);
  return out;
}

const layoutCache = new Map();

/**
 * How a text is drawn: lines of { x, y, h, size, text, styles, prefix, quote, code, rule, done } in page
 * units relative to the text's corner, and the size of the whole.
 */
function textLayout(t, s, width) {
  const key = `${markdownText ? 1 : 0}|${s}|${width}|${t}`;
  const hit = layoutCache.get(key);
  if (hit) return hit;
  const lines = [];
  let y = 0;
  let maxW = 0;
  const add = (para, opt) => {
    const size = s * (opt.scale || 1);
    const indent = (opt.indent || 0) * s;
    const prefixW = opt.prefix ? runAdvance(opt.prefix) * size : 0;
    const parts = width > 0 ? wrapPara(para.text, Math.max(1, (width - indent - prefixW) / size)) : [para.text];
    let at = 0;
    parts.forEach((part, k) => {
      const h = size * TEXT_LINE;
      lines.push({
        x: indent + prefixW, y, h, size, text: part, styles: para.styles.slice(at, at + part.length),
        prefix: k === 0 ? opt.prefix : '', prefixX: indent, quote: opt.quote, code: opt.code, done: opt.done,
      });
      maxW = Math.max(maxW, indent + prefixW + runAdvance(part) * size);
      at += part.length;
      y += h;
    });
  };
  const src = t.split('\n');
  if (!markdownText) {
    for (const line of src) add({ text: line, styles: new Array(line.length).fill(0) }, {});
  } else {
    let fence = false;
    for (const line of src) {
      if (/^\s*(```|~~~)/.test(line)) {
        fence = !fence;
        continue;
      }
      if (fence) {
        add({ text: line, styles: new Array(line.length).fill(MD_C) }, { code: true, indent: 0.3 });
        continue;
      }
      let m;
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
        lines.push({ x: 0, y, h: s * TEXT_LINE * 0.8, size: s, text: '', styles: [], rule: true });
        y += s * TEXT_LINE * 0.8;
        continue;
      }
      if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) {
        add(parseInline(m[2], MD_B), { scale: HEADING_SCALE[m[1].length - 1] });
        continue;
      }
      if ((m = /^>\s?(.*)$/.exec(line))) {
        add(parseInline(m[1]), { quote: true, indent: 0.8 });
        continue;
      }
      if ((m = /^([ \t]*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line))) {
        const done = m[2] !== ' ';
        add(parseInline(m[3], done ? MD_S : 0), { indent: listLevel(m[1]) * 1.5, prefix: done ? '☑ ' : '☐ ', done });
        continue;
      }
      if ((m = /^([ \t]*)[-*+]\s+(.*)$/.exec(line))) {
        const level = listLevel(m[1]);
        add(parseInline(m[2]), { indent: level * 1.5 + 0.2, prefix: `${['•', '◦', '▪'][level % 3]} ` });
        continue;
      }
      if ((m = /^([ \t]*)(\d{1,9}[.)])\s+(.*)$/.exec(line))) {
        add(parseInline(m[3]), { indent: listLevel(m[1]) * 1.5, prefix: `${m[2]} ` });
        continue;
      }
      add(parseInline(line), {});
    }
  }
  const out = { lines, w: maxW, h: Math.max(y, s * TEXT_LINE) };
  if (layoutCache.size > 500) layoutCache.clear();
  layoutCache.set(key, out);
  return out;
}

function listLevel(lead) {
  let n = 0;
  for (const ch of lead) n += ch === '\t' ? 4 : 1;
  return Math.floor(n / 2);
}

/** Draws one run of characters at a font size, keeping each to its fixed place (see charAdvance). */
function drawRun(ctx, text, x, y, size) {
  for (const ch of text) {
    const adv = charAdvance(ch);
    if (adv > 0 && !/\s/.test(ch)) {
      const real = glyphWidth(ch);
      if (real > adv * 1.02) {
        // Wider in this font than its place: drawn a little narrower so that it keeps to its place.
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(adv / real, 1);
        ctx.fillText(ch, 0, 0);
        ctx.restore();
      } else {
        // Narrower (a proportional font): drawn in the middle of its place.
        ctx.fillText(ch, x + ((adv - Math.max(0, real)) * size) / 2, y);
      }
    }
    x += adv * size;
  }
  return x;
}

function drawText(ctx, tx, dx, dy) {
  const lay = textLayout(tx.t, tx.s, tx.w);
  const ox = tx.x + dx;
  const oy = tx.y + dy;
  const boxW = tx.w > 0 ? tx.w : Math.max(tx.s, lay.w);
  ctx.save();
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  for (const ln of lay.lines) {
    const top = oy + ln.y;
    const mid = top + ln.h / 2;
    if (ln.rule) {
      ctx.globalAlpha = 0.5;
      ctx.fillStyle = tx.c;
      ctx.fillRect(ox, mid - Math.max(1, tx.s * 0.05) / 2, boxW, Math.max(1, tx.s * 0.05));
      ctx.globalAlpha = 1;
      continue;
    }
    if (ln.code) {
      ctx.fillStyle = 'rgba(128,128,128,0.15)';
      ctx.fillRect(ox, top, boxW, ln.h);
    }
    if (ln.quote) {
      ctx.fillStyle = tx.c;
      ctx.globalAlpha = 0.35;
      ctx.fillRect(ox + tx.s * 0.15, top, Math.max(1.5, tx.s * 0.12), ln.h);
      ctx.globalAlpha = 1;
    }
    ctx.globalAlpha = ln.quote || ln.done ? 0.7 : 1;
    ctx.fillStyle = tx.c;
    if (ln.prefix) {
      ctx.font = `${ln.size}px ${TEXT_FONT}`;
      drawRun(ctx, ln.prefix, ox + ln.prefixX, mid, ln.size);
    }
    // Runs of characters of one style.
    let x = ox + ln.x;
    let i = 0;
    while (i < ln.text.length) {
      const f = ln.styles[i] || 0;
      let j = i + 1;
      while (j < ln.text.length && (ln.styles[j] || 0) === f) j++;
      const run = ln.text.slice(i, j);
      const w = runAdvance(run) * ln.size;
      if (f & (MD_H | MD_C)) {
        ctx.save();
        ctx.globalAlpha = 1;
        ctx.fillStyle = f & MD_H ? 'rgba(255,214,0,0.45)' : 'rgba(128,128,128,0.18)';
        ctx.fillRect(x, top + ln.h * 0.12, w, ln.h * 0.76);
        ctx.restore();
      }
      ctx.font = `${f & MD_I ? 'italic ' : ''}${f & MD_B ? 'bold ' : ''}${ln.size}px ${TEXT_FONT}`;
      drawRun(ctx, run, x, mid, ln.size);
      const lw = Math.max(1, ln.size * 0.06);
      if (f & MD_S) ctx.fillRect(x, mid - lw / 2, w, lw);
      if (f & MD_L) ctx.fillRect(x, mid + ln.size * 0.55, w, lw);
      x += w;
      i = j;
    }
    ctx.globalAlpha = 1;
  }
  ctx.restore();
}

// ---------------------------------------------------------------------------
// Shape correction
// ---------------------------------------------------------------------------

function resample(P, count) {
  let total = 0;
  for (let i = 1; i < P.length; i++) total += Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]);
  const out = [P[0]];
  if (total <= 0) return { pts: out, total };
  const step = total / (count - 1);
  let need = step;
  for (let i = 1; i < P.length; i++) {
    let ax = P[i - 1][0];
    let ay = P[i - 1][1];
    let seg = Math.hypot(P[i][0] - ax, P[i][1] - ay);
    while (seg >= need && out.length < count - 1) {
      const t = need / seg;
      ax += (P[i][0] - ax) * t;
      ay += (P[i][1] - ay) * t;
      out.push([ax, ay]);
      seg -= need;
      need = step;
    }
    need -= seg;
  }
  out.push(P[P.length - 1]);
  return { pts: out, total };
}

function distToSegment(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2, 0, 1) : 0;
  return Math.hypot(a[0] + dx * t - p[0], a[1] + dy * t - p[1]);
}

/** Ramer-Douglas-Peucker: the corners of a polyline. */
function simplify(P, eps) {
  if (P.length < 3) return P.slice();
  let worst = 0;
  let index = 0;
  for (let i = 1; i < P.length - 1; i++) {
    const d = distToSegment(P[i], P[0], P[P.length - 1]);
    if (d > worst) {
      worst = d;
      index = i;
    }
  }
  if (worst <= eps) return [P[0], P[P.length - 1]];
  return simplify(P.slice(0, index + 1), eps).slice(0, -1).concat(simplify(P.slice(index), eps));
}

function meanDeviation(P, V, closed) {
  let sum = 0;
  const edges = closed ? V.length : V.length - 1;
  for (const p of P) {
    let best = Infinity;
    for (let i = 0; i < edges; i++) best = Math.min(best, distToSegment(p, V[i], V[(i + 1) % V.length]));
    sum += best;
  }
  return sum / P.length;
}

/** Input points closer than `gap` to the one before are dropped, so that sensor noise does not lengthen the path. */
function decimate(pts, gap) {
  const out = [];
  const n = pts.length / 3;
  for (let i = 0; i < n; i++) {
    const p = [pts[i * 3], pts[i * 3 + 1]];
    const last = out[out.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) >= gap) out.push(p);
  }
  if (out.length > 1) {
    const end = [pts[(n - 1) * 3], pts[(n - 1) * 3 + 1]];
    const last = out[out.length - 1];
    if (last[0] !== end[0] || last[1] !== end[1]) out.push(end);
  }
  return out;
}

function noArrow(why) {
  shapeInfo.arrow = why;
  return null;
}

/** What the last recognition saw, for the 補正の診断 notice. */
const shapeInfo = { text: '', arrow: '' };

/**
 * Crossings of a stroke over the parabola that best follows it (in the frame of its chord a→b).
 * A straight or evenly bent stroke has none; every wave of a wavy one adds one.
 */
function countWiggles(Q, a, b, margin) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (len < 1 || Q.length < 5) return 0;
  const ux = (b[0] - a[0]) / len;
  const uy = (b[1] - a[1]) / len;
  const us = [];
  const vs = [];
  for (const p of Q) {
    const x = p[0] - a[0];
    const y = p[1] - a[1];
    us.push((x * ux + y * uy) / len);
    vs.push(-x * uy + y * ux);
  }
  // Least squares: v = c0 + c1 u + c2 u²
  const S = [0, 0, 0, 0, 0];
  const T = [0, 0, 0];
  for (let i = 0; i < us.length; i++) {
    let pw = 1;
    for (let k = 0; k < 5; k++) {
      S[k] += pw;
      if (k < 3) T[k] += pw * vs[i];
      pw *= us[i];
    }
  }
  const M = [[S[0], S[1], S[2], T[0]], [S[1], S[2], S[3], T[1]], [S[2], S[3], S[4], T[2]]];
  for (let c = 0; c < 3; c++) {
    let piv = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-12) return 0;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k < 4; k++) M[r][k] -= f * M[c][k];
    }
  }
  const c0 = M[0][3] / M[0][0];
  const c1 = M[1][3] / M[1][1];
  const c2 = M[2][3] / M[2][2];
  let wiggles = 0;
  let side = 0;
  for (let i = 0; i < us.length; i++) {
    const r = vs[i] - (c0 + c1 * us[i] + c2 * us[i] * us[i]);
    const now = r > margin ? 1 : r < -margin ? -1 : 0;
    if (now && side && now !== side) wiggles++;
    if (now) side = now;
  }
  return wiggles;
}

/** A line that is almost horizontal or vertical becomes exactly so. */
function snapLine(from, to) {
  const end = to.slice();
  const ang = Math.abs(Math.atan2(end[1] - from[1], end[0] - from[0]));
  const snap = (6 * Math.PI) / 180;
  if (ang < snap || ang > Math.PI - snap) end[1] = from[1];
  else if (Math.abs(ang - Math.PI / 2) < snap) end[0] = from[0];
  return [from, end];
}

function toStrokePoints(V, closed) {
  const out = [];
  for (const v of V) out.push(v[0], v[1], 0.5);
  if (closed) out.push(V[0][0], V[0][1], 0.5);
  return out;
}

/** Corners of a closed loop, wherever along the outline the stroke happened to start. */
function closedCorners(P, diag) {
  let far = 0;
  let farDist = 0;
  for (let i = 1; i < P.length; i++) {
    const d = Math.hypot(P[i][0] - P[0][0], P[i][1] - P[0][1]);
    if (d > farDist) {
      farDist = d;
      far = i;
    }
  }
  const eps = 0.06 * diag;
  let V = simplify(P.slice(0, far + 1), eps).slice(0, -1)
    .concat(simplify(P.slice(far).concat([P[0]]), eps).slice(0, -1));

  // The two ends of the stroke meet at one corner, or overshoot each other near it.
  const merged = [];
  for (const v of V) {
    const last = merged[merged.length - 1];
    if (last && Math.hypot(v[0] - last[0], v[1] - last[1]) < 0.12 * diag) {
      merged[merged.length - 1] = [(v[0] + last[0]) / 2, (v[1] + last[1]) / 2];
    } else {
      merged.push(v);
    }
  }
  if (merged.length > 2) {
    const a = merged[0];
    const b = merged[merged.length - 1];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.12 * diag) {
      merged[0] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      merged.pop();
    }
  }
  V = merged;

  // A vertex in the middle of a straight edge (such as the starting point) is not a corner.
  let removed = true;
  while (removed && V.length > 3) {
    removed = false;
    for (let i = 0; i < V.length; i++) {
      const a = V[(i + V.length - 1) % V.length];
      const b = V[i];
      const c = V[(i + 1) % V.length];
      const ang = Math.abs(Math.atan2(a[1] - b[1], a[0] - b[0]) - Math.atan2(c[1] - b[1], c[0] - b[0]));
      const inner = ang > Math.PI ? TAU - ang : ang;
      if (inner > (155 * Math.PI) / 180) {
        V.splice(i, 1);
        removed = true;
        break;
      }
    }
  }
  return V;
}

/** Turns a four-cornered loop with right angles into an exact rectangle. */
function squareUp(V) {
  for (let i = 0; i < 4; i++) {
    const a = V[(i + 3) % 4];
    const b = V[i];
    const c = V[(i + 1) % 4];
    const ang = Math.abs(Math.atan2(a[1] - b[1], a[0] - b[0]) - Math.atan2(c[1] - b[1], c[0] - b[0]));
    const inner = ang > Math.PI ? TAU - ang : ang;
    if (Math.abs(inner - Math.PI / 2) > (20 * Math.PI) / 180) return V;
  }
  // Average direction of the edges, folded into a quarter turn.
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < 4; i++) {
    const a = V[i];
    const b = V[(i + 1) % 4];
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]) * 4;
    sx += Math.cos(ang);
    sy += Math.sin(ang);
  }
  let theta = Math.atan2(sy, sx) / 4;
  if (Math.abs(theta) < (8 * Math.PI) / 180) theta = 0;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const v of V) {
    const x = v[0] * cos + v[1] * sin;
    const y = -v[0] * sin + v[1] * cos;
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  }
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => [x * cos - y * sin, x * sin + y * cos]);
}

/** How well the loop matches an ellipse; returns the ellipse and its error (0 is perfect). */
function fitEllipse(P) {
  let mx = 0;
  let my = 0;
  for (const p of P) {
    mx += p[0];
    my += p[1];
  }
  mx /= P.length;
  my /= P.length;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const p of P) {
    sxx += (p[0] - mx) ** 2;
    syy += (p[1] - my) ** 2;
    sxy += (p[0] - mx) * (p[1] - my);
  }
  let theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  let cos = Math.cos(theta);
  let sin = Math.sin(theta);
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const R = P.map((p) => {
    const x = p[0] * cos + p[1] * sin;
    const y = -p[0] * sin + p[1] * cos;
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
    return [x, y];
  });
  let rx = (x1 - x0) / 2;
  let ry = (y1 - y0) / 2;
  if (rx <= 0 || ry <= 0) return null;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  let err = 0;
  for (const p of R) err += (Math.hypot((p[0] - cx) / rx, (p[1] - cy) / ry) - 1) ** 2;
  err = Math.sqrt(err / R.length);

  const center = [cx * cos - cy * sin, cx * sin + cy * cos];
  if (Math.abs(rx - ry) / Math.max(rx, ry) < 0.15) {
    rx = (rx + ry) / 2;
    ry = rx;
    theta = 0;
  } else {
    // Nearly upright ellipses become exactly upright.
    const quarter = Math.round(theta / (Math.PI / 2)) * (Math.PI / 2);
    if (Math.abs(theta - quarter) < (10 * Math.PI) / 180) theta = quarter;
  }
  cos = Math.cos(theta);
  sin = Math.sin(theta);
  const V = [];
  for (let i = 0; i < 72; i++) {
    const a = (i / 72) * TAU;
    const x = rx * Math.cos(a);
    const y = ry * Math.sin(a);
    V.push([center[0] + x * cos - y * sin, center[1] + x * sin + y * cos]);
  }
  return { err, V };
}

/**
 * Recognizes a straight line, a polyline, an ellipse/circle or a polygon in the raw points of a
 * stroke and returns the corrected points, or null when the stroke looks like handwriting.
 */
function recognizeShape(pts) {
  const count = pts.length / 3;
  shapeInfo.text = `点 ${count} 個`;
  if (count < 2) return null;
  let src = pts;
  if (count < 6) {
    // A quick stroke has only a few points: fill in between them so that it is judged like any other.
    src = [];
    const total2 = [];
    let len = 0;
    for (let i = 1; i < count; i++) len += Math.hypot(pts[i * 3] - pts[i * 3 - 3], pts[i * 3 + 1] - pts[i * 3 - 2]);
    for (let i = 1; i < count; i++) {
      const seg = Math.hypot(pts[i * 3] - pts[i * 3 - 3], pts[i * 3 + 1] - pts[i * 3 - 2]);
      const k = Math.max(1, Math.ceil(seg / 6));
      for (let j = 0; j < k; j++) {
        const t = j / k;
        src.push(pts[i * 3 - 3] + (pts[i * 3] - pts[i * 3 - 3]) * t, pts[i * 3 - 2] + (pts[i * 3 + 1] - pts[i * 3 - 2]) * t, 0.5);
      }
    }
    src.push(pts[count * 3 - 3], pts[count * 3 - 2], 0.5);
    total2.length = 0;
    if (len < 40) return null;
  }
  const raw = decimate(src, 4);
  if (raw.length < 4) return null;
  const { pts: P, total } = resample(raw, 96);
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const p of P) {
    x0 = Math.min(x0, p[0]);
    x1 = Math.max(x1, p[0]);
    y0 = Math.min(y0, p[1]);
    y1 = Math.max(y1, p[1]);
  }
  const diag = Math.hypot(x1 - x0, y1 - y0);
  shapeInfo.text = `点 ${count} 個, 長さ ${Math.round(total)}, 大きさ ${Math.round(diag)}`;
  if (total < 40 || diag < 25) return null;

  const first = P[0];
  const last = P[P.length - 1];
  const gap = Math.hypot(last[0] - first[0], last[1] - first[1]);

  if (gap >= 0.2 * total) {
    // A hand-drawn line is never perfectly straight, and its ends hook or shake as the pen
    // lands and lifts: judge it by its middle part.
    const n = P.length - 1;
    const i0 = Math.round(0.06 * n);
    const i1 = Math.round(0.85 * n);
    const a = P[i0];
    const b = P[i1];
    const midChord = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let bow = 0;
    for (let i = i0; i <= i1; i++) bow = Math.max(bow, distToSegment(P[i], a, b));
    const midLen = ((i1 - i0) / n) * total;
    // How many times the stroke crosses its own smooth bend from one clear side to the other: a wavy line does.
    const wiggles = countWiggles(P.slice(i0, i1 + 1), a, b, Math.max(2.5, 0.015 * midChord));
    shapeInfo.text += `, 直線度 ${(midChord / midLen).toFixed(2)}（0.5 以上）, 曲がり ${((100 * bow) / Math.max(1, midChord)).toFixed(1)}%, 波打ち ${wiggles} 回（0〜1 回で直線）`;
    // A clean arc becomes a true arc; a stroke that runs one way, crossing its chord at most once, becomes a line.
    const circle = bow > 0.12 * midChord ? fitCircle(P.slice(i0, i1 + 1)) : null;
    if (circle) shapeInfo.text += `, 円弧への当てはまり ${(circle.err * 100).toFixed(1)}%（5% 以下で弧）`;
    if (circle && circle.err < 0.05) {
      const a0 = Math.atan2(first[1] - circle.cy, first[0] - circle.cx);
      let prev = a0;
      let sweep = 0;
      for (let i = 1; i < P.length; i++) {
        const ang = Math.atan2(P[i][1] - circle.cy, P[i][0] - circle.cx);
        sweep += wrapAngle(ang - prev);
        prev = ang;
      }
      if (Math.abs(sweep) >= 0.25 && Math.abs(sweep) <= 3.3) {
        const steps = Math.max(10, Math.ceil(Math.abs(sweep) / 0.07));
        const arc = [];
        for (let i = 0; i <= steps; i++) {
          const ang = a0 + (sweep * i) / steps;
          arc.push([circle.cx + circle.R * Math.cos(ang), circle.cy + circle.R * Math.sin(ang)]);
        }
        return toStrokePoints(arc, false);
      }
    }
    if (midChord > 0 && wiggles < 2 && midChord / midLen >= 0.5) {
      // The line runs along the middle part, from where the pen landed to where it left.
      const ux = (b[0] - a[0]) / midChord;
      const uy = (b[1] - a[1]) / midChord;
      const along = (p) => (p[0] - a[0]) * ux + (p[1] - a[1]) * uy;
      const s0 = along(first);
      const s1 = along(last);
      const from = [a[0] + ux * s0, a[1] + uy * s0];
      const end = [a[0] + ux * s1, a[1] + uy * s1];
      return toStrokePoints(snapLine(from, end), false);
    }
    const V = simplify(P, Math.max(6, 0.05 * diag));
    // Only strokes that hug their straight segments: a curve also has few "corners".
    if (V.length >= 3 && V.length <= 5 && meanDeviation(P, V, false) < 0.007 * diag) return toStrokePoints(V, false);
    return null;
  }

  const ellipse = fitEllipse(P);
  if (ellipse && ellipse.err < 0.085) return toStrokePoints(ellipse.V, true);
  let V = closedCorners(P, diag);
  if (V.length >= 3 && V.length <= 6 && meanDeviation(P, V, true) < 0.035 * diag) {
    if (V.length === 4) V = squareUp(V);
    return toStrokePoints(V, true);
  }
  if (ellipse && ellipse.err < 0.13) return toStrokePoints(ellipse.V, true);
  return null;
}

/**
 * A corrected shape follows the pen for as long as it stays down. A closed shape grows and shrinks
 * around its center; a line or polyline turns and stretches around its starting point.
 */
function startResize(shape, penX, penY) {
  const n = shape.length / 3;
  const closed = n > 2 && shape[0] === shape[(n - 1) * 3] && shape[1] === shape[(n - 1) * 3 + 1];
  let cx = shape[0];
  let cy = shape[1];
  if (closed) {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let i = 0; i < shape.length; i += 3) {
      x0 = Math.min(x0, shape[i]);
      x1 = Math.max(x1, shape[i]);
      y0 = Math.min(y0, shape[i + 1]);
      y1 = Math.max(y1, shape[i + 1]);
    }
    cx = (x0 + x1) / 2;
    cy = (y0 + y1) / 2;
  }
  return { base: shape.slice(), closed, cx, cy, vx: penX - cx, vy: penY - cy };
}

function resizeShape(rs, penX, penY) {
  const from = Math.hypot(rs.vx, rs.vy);
  if (from < 8) return rs.base.slice();
  const vx = penX - rs.cx;
  const vy = penY - rs.cy;
  const scale = Math.max(0.05, Math.hypot(vx, vy) / from);
  let turn = rs.closed ? 0 : Math.atan2(vy, vx) - Math.atan2(rs.vy, rs.vx);
  if (rs.base.length === 6) {
    // A single line keeps snapping to horizontal and vertical.
    const ang = Math.atan2(rs.base[4] - rs.cy, rs.base[3] - rs.cx) + turn;
    const quarter = Math.round(ang / (Math.PI / 2)) * (Math.PI / 2);
    if (Math.abs(ang - quarter) < (4 * Math.PI) / 180) turn += quarter - ang;
  }
  const cos = Math.cos(turn) * scale;
  const sin = Math.sin(turn) * scale;
  const out = rs.base.slice();
  for (let i = 0; i < out.length; i += 3) {
    const dx = rs.base[i] - rs.cx;
    const dy = rs.base[i + 1] - rs.cy;
    out[i] = rs.cx + dx * cos - dy * sin;
    out[i + 1] = rs.cy + dx * sin + dy * cos;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Arrows: a straight or curved shaft with an arrowhead
// ---------------------------------------------------------------------------

function wrapAngle(a) {
  let r = a;
  while (r > Math.PI) r -= TAU;
  while (r <= -Math.PI) r += TAU;
  return r;
}

/** Least-squares circle through the points; `err` is the relative root-mean-square deviation. */
function fitCircle(P) {
  const n = P.length;
  let mx = 0;
  let my = 0;
  for (const p of P) {
    mx += p[0];
    my += p[1];
  }
  mx /= n;
  my /= n;
  let suu = 0;
  let svv = 0;
  let suv = 0;
  let suuu = 0;
  let svvv = 0;
  let suvv = 0;
  let svuu = 0;
  for (const p of P) {
    const u = p[0] - mx;
    const v = p[1] - my;
    suu += u * u;
    svv += v * v;
    suv += u * v;
    suuu += u * u * u;
    svvv += v * v * v;
    suvv += u * v * v;
    svuu += v * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-9) return null;
  const r1 = 0.5 * (suuu + suvv);
  const r2 = 0.5 * (svvv + svuu);
  const cx = mx + (r1 * svv - r2 * suv) / det;
  const cy = my + (suu * r2 - suv * r1) / det;
  let R = 0;
  for (const p of P) R += Math.hypot(p[0] - cx, p[1] - cy);
  R /= n;
  if (!(R > 0)) return null;
  let err = 0;
  for (const p of P) err += (Math.hypot(p[0] - cx, p[1] - cy) - R) ** 2;
  return { cx, cy, R, err: Math.sqrt(err / n) / R };
}

/** Points of the two barbs of an arrowhead whose tip is at `tip`, pointing along `heading`. */
function headPoints(tip, heading, length, half) {
  const back = heading + Math.PI;
  return [
    [tip[0] + length * Math.cos(back + half), tip[1] + length * Math.sin(back + half)],
    tip,
    [tip[0] + length * Math.cos(back - half), tip[1] + length * Math.sin(back - half)],
  ];
}

function headLength(measured, shaft) {
  return clamp(measured, 14, Math.max(14, Math.min(120, 0.4 * shaft)));
}

/**
 * Recognizes a shaft (straight, or an arc) that ends in an arrowhead drawn with the same stroke:
 * out to the tip, then back along one or both barbs. Returns { shaft, head } points, or null.
 */
function recognizeArrow(pts) {
  shapeInfo.arrow = '';
  const count = pts.length / 3;
  if (count < 8) return noArrow('点が少ない');
  const raw = decimate(pts, 4);
  if (raw.length < 8) return noArrow('点が少ない(間引き後)');
  let total = 0;
  for (let i = 1; i < raw.length; i++) total += Math.hypot(raw[i][0] - raw[i - 1][0], raw[i][1] - raw[i - 1][1]);
  if (total < 60) return noArrow('短い');

  // The tip is where the pen turns back on itself for the first time: the end of the shaft.
  const first = raw[0];
  const cum = [0];
  for (let i = 1; i < raw.length; i++) cum.push(cum[i - 1] + Math.hypot(raw[i][0] - raw[i - 1][0], raw[i][1] - raw[i - 1][1]));
  const reach = clamp(0.04 * total, 6, 25);
  let tipIndex = -1;
  let best = 1.5; // radians: turning back by more than about 85°
  for (let i = 1; i < raw.length - 1; i++) {
    let jb = i - 1;
    while (jb > 0 && cum[i] - cum[jb] < reach) jb--;
    let jf = i + 1;
    while (jf < raw.length - 1 && cum[jf] - cum[i] < reach) jf++;
    if (cum[i] - cum[jb] < reach * 0.5 || cum[jf] - cum[i] < reach * 0.5) continue;
    const turn = Math.abs(wrapAngle(
      Math.atan2(raw[jf][1] - raw[i][1], raw[jf][0] - raw[i][0]) - Math.atan2(raw[i][1] - raw[jb][1], raw[i][0] - raw[jb][0]),
    ));
    if (turn > best) {
      best = turn;
      tipIndex = i;
    } else if (tipIndex >= 0 && turn < 1.5) {
      break; // past the first cusp
    }
  }
  if (tipIndex < 4) return noArrow('折り返しなし');
  const farIndex = tipIndex;
  const chord = Math.hypot(raw[tipIndex][0] - first[0], raw[tipIndex][1] - first[1]);
  if (chord < 40) return noArrow('軸が短い');
  const S = resample(raw.slice(0, tipIndex + 1), 64).pts;
  const T = resample(raw.slice(tipIndex), 64).pts;
  const pathLen = (Q) => {
    let sum = 0;
    for (let i = 1; i < Q.length; i++) sum += Math.hypot(Q[i][0] - Q[i - 1][0], Q[i][1] - Q[i - 1][1]);
    return sum;
  };
  const shaftLen = pathLen(S);
  const tailLen = pathLen(T);
  if (tailLen < 0.12 * shaftLen || tailLen > 0.9 * shaftLen) return noArrow('軸が短い');

  // The shaft: a line, or else an arc of a circle.
  const rawTip = raw[farIndex];
  let maxDev = 0;
  for (const p of S) maxDev = Math.max(maxDev, distToSegment(p, first, rawTip));
  let shaft;
  let heading;
  if (maxDev < 0.07 * chord) {
    let ang = Math.atan2(rawTip[1] - first[1], rawTip[0] - first[0]);
    const quarter = Math.round(ang / (Math.PI / 2)) * (Math.PI / 2);
    if (Math.abs(ang - quarter) < (6 * Math.PI) / 180) ang = quarter;
    shaft = [first, [first[0] + Math.cos(ang) * chord, first[1] + Math.sin(ang) * chord]];
    heading = ang;
  } else {
    const c = fitCircle(S);
    if (!c || c.err > 0.08) return noArrow('矢尻の長さが不適');
    const a0 = Math.atan2(S[0][1] - c.cy, S[0][0] - c.cx);
    let prev = a0;
    let sweep = 0;
    for (let i = 1; i < S.length; i++) {
      const a = Math.atan2(S[i][1] - c.cy, S[i][0] - c.cx);
      sweep += wrapAngle(a - prev);
      prev = a;
    }
    sweep += wrapAngle(Math.atan2(rawTip[1] - c.cy, rawTip[0] - c.cx) - prev);
    if (Math.abs(sweep) < 0.35 || Math.abs(sweep) > 2.9) return noArrow('弧の当てはめ失敗'); // between 20° and 166°
    const steps = Math.max(10, Math.ceil(Math.abs(sweep) / 0.07));
    shaft = [];
    for (let i = 0; i <= steps; i++) {
      const a = a0 + (sweep * i) / steps;
      shaft.push([c.cx + c.R * Math.cos(a), c.cy + c.R * Math.sin(a)]);
    }
    const a1 = a0 + sweep;
    heading = Math.atan2(Math.sign(sweep) * Math.cos(a1), -Math.sign(sweep) * Math.sin(a1));
  }
  const tip = shaft[shaft.length - 1];

  // The barbs: the far ends of the excursions from the tip.
  const D = T.map((p) => Math.hypot(p[0] - rawTip[0], p[1] - rawTip[1]));
  const maxD = Math.max(...D);
  if (maxD < 0.06 * chord || maxD > 0.5 * chord) return noArrow('弧が円に合わない');
  const peaks = [];
  for (let i = 1; i < T.length; i++) {
    let top = true;
    for (let j = Math.max(0, i - 4); j <= Math.min(T.length - 1, i + 4); j++) if (D[j] > D[i]) top = false;
    if (top && D[i] >= 0.4 * maxD) peaks.push(i);
  }
  peaks.sort((p, q) => D[q] - D[p]);
  const dirOf = (i) => Math.atan2(T[i][1] - rawTip[1], T[i][0] - rawTip[0]);
  const barbs = [];
  for (const i of peaks) {
    if (barbs.length && Math.abs(wrapAngle(dirOf(i) - dirOf(barbs[0]))) < 0.3) continue;
    barbs.push(i);
    if (barbs.length === 2) break;
  }
  if (!barbs.length) return noArrow('弧の角度が範囲外');
  const back = heading + Math.PI;
  const rel = barbs.map((i) => wrapAngle(dirOf(i) - back));
  for (const r of rel) if (Math.abs(r) < 0.12 || Math.abs(r) > 1.4) return noArrow('矢尻の大きさが不適'); // 10°–70° off the shaft
  const half = clamp(rel.reduce((s, r) => s + Math.abs(r), 0) / rel.length, 0.35, 0.7);
  const len = headLength(barbs.reduce((s, i) => s + D[i], 0) / barbs.length, chord);
  return { shaft: toStrokePoints(shaft, false), head: toStrokePoints(headPoints(tip, heading, len, half), false) };
}

/**
 * A "V" drawn as its own stroke at the end of a straight line (the line is `line`: x0, y0, x1, y1)
 * becomes a symmetric arrowhead on that line. Returns the head's points or null.
 */
function attachChevron(line, vpts) {
  if (line.length !== 6 || vpts.length < 18) return null;
  const raw = [];
  for (let i = 0; i < vpts.length; i += 3) raw.push([vpts[i], vpts[i + 1]]);
  const { pts: P, total } = resample(raw, 48);
  if (total < 24 || total > 400) return null;
  const V = simplify(P, Math.max(4, 0.06 * total));
  if (V.length !== 3 || meanDeviation(P, V, false) > 0.03 * total) return null;
  const a = V[0];
  const t = V[1];
  const b = V[2];
  const la = Math.hypot(a[0] - t[0], a[1] - t[1]);
  const lb = Math.hypot(b[0] - t[0], b[1] - t[1]);
  if (la < 10 || lb < 10 || la / lb > 2 || lb / la > 2) return null;
  const lineLen = Math.hypot(line[3] - line[0], line[4] - line[1]);
  if (lineLen < 40) return null;
  const d0 = Math.hypot(line[0] - t[0], line[1] - t[1]);
  const d1 = Math.hypot(line[3] - t[0], line[4] - t[1]);
  const atEnd = d1 <= d0;
  if (Math.min(d0, d1) > Math.max(24, 0.25 * lineLen)) return null;
  const tip = atEnd ? [line[3], line[4]] : [line[0], line[1]];
  const from = atEnd ? [line[0], line[1]] : [line[3], line[4]];
  const heading = Math.atan2(tip[1] - from[1], tip[0] - from[0]);
  const open = Math.atan2((a[1] + b[1]) / 2 - t[1], (a[0] + b[0]) / 2 - t[0]);
  if (Math.abs(wrapAngle(open - (heading + Math.PI))) > 0.9) return null; // the V must open backwards
  const inner = Math.abs(wrapAngle(Math.atan2(a[1] - t[1], a[0] - t[0]) - Math.atan2(b[1] - t[1], b[0] - t[0])));
  if (inner < 0.3 || inner > 2.2) return null;
  return toStrokePoints(headPoints(tip, heading, headLength((la + lb) / 2, lineLen), clamp(inner / 2, 0.35, 0.7)), false);
}

function cloneStroke(st, pts) {
  const out = { t: st.t, c: st.c, w: st.w, s: true, k: false, pts };
  if (st.f) out.f = st.f;
  return out;
}

// ---------------------------------------------------------------------------
// Images placed on a page
// ---------------------------------------------------------------------------

const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif'];
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', bmp: 'image/bmp', avif: 'image/avif',
};
let appRef = null;
const imageCache = new Map(); // path -> { img, state: 'loading' | 'ready' | 'missing', at, promise }
const imageHooks = new Set(); // called with the path when an image has finished loading

// Where image files went when they were renamed or moved while the app was running (old -> new).
const movedFiles = new Map();
let nameIndex = null; // file name -> [TFile], made again after files are added, removed or renamed

function forgetFileIndex() {
  nameIndex = null;
}

function filesNamed(name) {
  if (!appRef) return [];
  if (!nameIndex) {
    nameIndex = new Map();
    for (const f of appRef.vault.getFiles()) {
      const key = f.name.toLowerCase();
      const list = nameIndex.get(key);
      if (list) list.push(f);
      else nameIndex.set(key, [f]);
    }
  }
  return nameIndex.get(name.toLowerCase()) || [];
}

/** How many folders, counted from the file upwards, two paths have in common. */
function sharedTail(a, b) {
  const x = a.split('/');
  const y = b.split('/');
  let n = 0;
  while (n < x.length && n < y.length && x[x.length - 1 - n] === y[y.length - 1 - n]) n++;
  return n;
}

/**
 * The file an image of a page points at. The path saved in the note is tried first; when there is
 * nothing there (the image was moved or renamed, here or on another device), the file is followed
 * to where it went, or looked for by its name anywhere in the vault.
 */
function resolveImageFile(path) {
  if (!appRef) return null;
  const vault = appRef.vault;
  const at = vault.getAbstractFileByPath(path);
  if (at instanceof TFile) return at;
  let to = path;
  for (let i = 0; i < 20 && movedFiles.has(to); i++) to = movedFiles.get(to);
  if (to !== path) {
    const f = vault.getAbstractFileByPath(to);
    if (f instanceof TFile) return f;
  }
  const name = path.split('/').pop();
  let best = null;
  let score = -1;
  for (const f of filesNamed(name)) {
    const sc = sharedTail(f.path, path);
    if (sc > score || (sc === score && best && f.path.length < best.path.length)) {
      best = f;
      score = sc;
    }
  }
  return best;
}

function forgetImage(path) {
  imageCache.delete(path);
}

function imageEntry(path) {
  let e = imageCache.get(path);
  if (e && !(e.state === 'missing' && Date.now() - e.at > 4000)) return e;
  e = { img: null, state: 'loading', at: Date.now(), promise: null };
  imageCache.set(path, e);
  e.promise = (async () => {
    try {
      const file = resolveImageFile(path);
      if (!(file instanceof TFile)) throw new Error('not found');
      const buf = await appRef.vault.readBinary(file);
      const url = URL.createObjectURL(new Blob([buf], { type: MIME[file.extension.toLowerCase()] || 'image/png' }));
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error('decode'));
        img.src = url;
      });
      e.img = img;
      e.state = 'ready';
    } catch (err) {
      e.state = 'missing';
      e.at = Date.now();
    }
    for (const hook of imageHooks) hook(path);
  })();
  return e;
}

function drawImages(ctx, page, hide) {
  for (const im of page.images) {
    if (hide && hide.has(im)) continue;
    const e = imageEntry(im.p);
    if (e.state === 'ready') {
      ctx.drawImage(e.img, im.x, im.y, im.w, im.h);
    } else {
      ctx.save();
      ctx.fillStyle = '#e5e7eb';
      ctx.fillRect(im.x, im.y, im.w, im.h);
      ctx.fillStyle = '#6b7280';
      ctx.font = `${Math.max(14, Math.min(28, im.w / 10))}px ${TEXT_FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(e.state === 'loading' ? '読み込み中…' : '画像が見つかりません', im.x + im.w / 2, im.y + im.h / 2);
      ctx.restore();
    }
  }
}

function ensureImages(page) {
  return Promise.all(page.images.map((im) => imageEntry(im.p).promise));
}

/**
 * Renders the pages of a PDF to PNG attachments (stored for the note at `notePath`) and returns
 * handwriting pages that carry them as background images.
 */
async function pdfToPages(app, buf, name, notePath, ownerDoc, opts) {
  const o = opts || {};
  const loading = new Notice('PDF を読み込んでいます…', 0);
  try {
    const pdfjs = await obsidian.loadPdfJs();
    const pdf = await pdfjs.getDocument({ data: new Uint8Array(buf) }).promise;
    const total = pdf.numPages;
    const count = Math.min(total, o.max || 60);
    const first = Math.max(1, o.from || 1);
    const base = name.replace(/\.[^.]+$/, '');
    const pages = [];
    for (let i = first; i <= count; i++) {
      loading.setMessage(`PDF を読み込んでいます… ${i} / ${count}`);
      const pp = await pdf.getPage(i);
      const v0 = pp.getViewport({ scale: 1 });
      const vp = pp.getViewport({ scale: 1600 / v0.width });
      const canvas = ownerDoc.createElement('canvas');
      canvas.width = Math.round(vp.width);
      canvas.height = Math.round(vp.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await pp.render({ canvasContext: ctx, viewport: vp }).promise;
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('ページを画像にできませんでした。');
      const path = await app.fileManager.getAvailablePathForAttachment(`${base}-${i}.png`, notePath);
      const file = await app.vault.createBinary(path, await blob.arrayBuffer());
      canvas.width = 0;
      canvas.height = 0;
      const fit = Math.min(PAGE_W / v0.width, PAGE_H / v0.height);
      const w = v0.width * fit;
      const hh = v0.height * fit;
      const page = newPage('blank');
      page.images.push({ p: file.path, x: (PAGE_W - w) / 2, y: (PAGE_H - hh) / 2, w, h: hh });
      pages.push(page);
    }
    if (pdf.destroy) pdf.destroy();
    return { pages, count, total };
  } finally {
    loading.hide();
  }
}

// ---------------------------------------------------------------------------
// Lasso selection
// ---------------------------------------------------------------------------

function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const yi = poly[i][1];
    const xj = poly[j][0];
    const yj = poly[j][1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function segmentsCross(ax, ay, bx, by, cx, cy, dx, dy) {
  const d1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const d2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
  const d3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
  const d4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
  return d1 * d2 < 0 && d3 * d4 < 0;
}

/** True when the lasso `poly` touches any part of the polyline `pts` (x, y, p, ...). */
function polyTouchesStroke(poly, pts) {
  const n = pts.length / 3;
  const step = Math.max(1, Math.floor(n / 300));
  let prevX = pts[0];
  let prevY = pts[1];
  for (let i = 0; i < n; i += step) {
    const x = pts[i * 3];
    const y = pts[i * 3 + 1];
    if (pointInPoly(x, y, poly)) return true;
    for (let j = 0, k = poly.length - 1; j < poly.length; k = j++) {
      if (segmentsCross(prevX, prevY, x, y, poly[k][0], poly[k][1], poly[j][0], poly[j][1])) return true;
    }
    prevX = x;
    prevY = y;
  }
  return false;
}

/** True when the lasso `poly` touches the rectangle. */
function polyTouchesRect(poly, x0, y0, x1, y1) {
  for (const [x, y] of [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) if (pointInPoly(x, y, poly)) return true;
  for (const [x, y] of poly) if (x >= x0 && x <= x1 && y >= y0 && y <= y1) return true;
  const edges = [[x0, y0, x1, y0], [x1, y0, x1, y1], [x1, y1, x0, y1], [x0, y1, x0, y0]];
  for (let j = 0, k = poly.length - 1; j < poly.length; k = j++) {
    for (const e of edges) if (segmentsCross(e[0], e[1], e[2], e[3], poly[k][0], poly[k][1], poly[j][0], poly[j][1])) return true;
  }
  return false;
}

/** The box around everything that is selected. */
function selectionBox(sel) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const take = (a, b, c, d) => {
    x0 = Math.min(x0, a);
    y0 = Math.min(y0, b);
    x1 = Math.max(x1, c);
    y1 = Math.max(y1, d);
  };
  for (const st of sel.strokes) {
    if (!st.pts.length) continue;
    const bb = bboxOf(st);
    const pad = st.w / 2 + 3;
    take(bb[0] - pad, bb[1] - pad, bb[2] + pad, bb[3] + pad);
  }
  for (const tx of sel.texts) {
    const size = textBox(tx);
    take(tx.x - 4, tx.y - 4, tx.x + size.w + 4, tx.y + size.h + 4);
  }
  for (const im of sel.images) take(im.x, im.y, im.x + im.w, im.y + im.h);
  return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
}

/** t: { s: scale, ox, oy: the point that stays put, dx, dy: shift afterwards } */
function xformStroke(st, t) {
  const pts = new Array(st.pts.length);
  for (let i = 0; i < st.pts.length; i += 3) {
    pts[i] = t.ox + (st.pts[i] - t.ox) * t.s + t.dx;
    pts[i + 1] = t.oy + (st.pts[i + 1] - t.oy) * t.s + t.dy;
    pts[i + 2] = st.k ? st.pts[i + 2] * t.s : st.pts[i + 2];
  }
  const out = { t: st.t, c: st.c, w: st.w * t.s, s: st.s, k: st.k, pts };
  if (st.f) out.f = st.f;
  return out;
}

function xformText(tx, t) {
  const out = { x: t.ox + (tx.x - t.ox) * t.s + t.dx, y: t.oy + (tx.y - t.oy) * t.s + t.dy, s: tx.s * t.s, c: tx.c, t: tx.t };
  if (tx.w > 0) out.w = tx.w * t.s;
  return out;
}

/** "x0,y0,x1,y1" (from an embed's #page=N&rect=...) as a box in page units, or null. */
function parseRect(subpath) {
  const m = /rect=(-?[\d.]+),(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)/.exec(subpath || '');
  if (!m) return null;
  const [x0, y0, x1, y1] = m.slice(1).map(Number);
  return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
}

function rectText(r) {
  return [r.x0, r.y0, r.x1, r.y1].map((v) => Math.round(v)).join(',');
}

function xformImage(im, t) {
  return { p: im.p, x: t.ox + (im.x - t.ox) * t.s + t.dx, y: t.oy + (im.y - t.oy) * t.s + t.dy, w: im.w * t.s, h: im.h * t.s };
}

// ---------------------------------------------------------------------------
// Rendering a page to an image
// ---------------------------------------------------------------------------

function paintInk(ctx, page) {
  drawImages(ctx, page, null);
  for (const st of page.strokes) drawStroke(ctx, st, false);
  for (const tx of page.texts) drawText(ctx, tx, 0, 0);
}

/**
 * The page as a PNG. `trim` crops to the ink; `rect` ({ x0, y0, x1, y1 } in page units) crops to
 * that part of the page; `transparent` leaves out the paper.
 */
async function renderPageBlob(ownerDoc, page, opts) {
  await ensureImages(page);
  let x0 = 0;
  let y0 = 0;
  let w = PAGE_W;
  let hh = PAGE_H;
  if (opts.rect) {
    x0 = clamp(opts.rect.x0, 0, PAGE_W - 10);
    y0 = clamp(opts.rect.y0, 0, PAGE_H - 10);
    w = Math.max(10, Math.min(PAGE_W, opts.rect.x1) - x0);
    hh = Math.max(10, Math.min(PAGE_H, opts.rect.y1) - y0);
  } else if (opts.trim) {
    let bx0 = Infinity;
    let by0 = Infinity;
    let bx1 = -Infinity;
    let by1 = -Infinity;
    for (const st of page.strokes) {
      if (!st.pts.length) continue;
      const bb = bboxOf(st);
      const pad = st.w + 4;
      bx0 = Math.min(bx0, bb[0] - pad);
      by0 = Math.min(by0, bb[1] - pad);
      bx1 = Math.max(bx1, bb[2] + pad);
      by1 = Math.max(by1, bb[3] + pad);
    }
    for (const tx of page.texts) {
      const size = textBox(tx);
      bx0 = Math.min(bx0, tx.x);
      by0 = Math.min(by0, tx.y);
      bx1 = Math.max(bx1, tx.x + size.w);
      by1 = Math.max(by1, tx.y + size.h);
    }
    for (const im of page.images) {
      bx0 = Math.min(bx0, im.x);
      by0 = Math.min(by0, im.y);
      bx1 = Math.max(bx1, im.x + im.w);
      by1 = Math.max(by1, im.y + im.h);
    }
    if (bx1 > bx0 && by1 > by0) {
      const margin = 30;
      x0 = Math.max(0, bx0 - margin);
      y0 = Math.max(0, by0 - margin);
      w = Math.max(40, Math.min(PAGE_W, bx1 + margin) - x0);
      hh = Math.max(40, Math.min(PAGE_H, by1 + margin) - y0);
    }
  }
  const outW = clamp(Math.round(w * 2), 240, 2400);
  const k = outW / w;
  const canvas = ownerDoc.createElement('canvas');
  canvas.width = outW;
  canvas.height = Math.max(1, Math.round(hh * k));
  const ctx = canvas.getContext('2d');
  ctx.setTransform(k, 0, 0, k, -x0 * k, -y0 * k);
  if (!opts.transparent) drawPaper(ctx, opts.trim && !opts.rect ? 'blank' : page.bg);
  paintInk(ctx, page);
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) {
        b.cssWidth = outW / 2; // natural size on screen
        b.cssHeight = canvas.height / 2;
        b.pxWidth = canvas.width;
        b.pxHeight = canvas.height;
      }
      canvas.width = 0; // frees the canvas memory at once (iPad)
      canvas.height = 0;
      return b ? resolve(b) : reject(new Error('画像の生成に失敗しました。'));
    }, opts.jpeg ? 'image/jpeg' : 'image/png', opts.jpeg ? 0.9 : undefined);
  });
}

/**
 * A PDF of JPEG pages, one image filling each A4 page.
 * `images`: [{ bytes: Uint8Array (JPEG), w, h }] with the pixel size of each image.
 */
function buildPdf(images) {
  const enc = new TextEncoder();
  const chunks = [];
  const offsets = [];
  let size = 0;
  const put = (data) => {
    const b = typeof data === 'string' ? enc.encode(data) : data;
    chunks.push(b);
    size += b.length;
  };
  const n = images.length;
  // Objects: 1 catalog, 2 pages, then for each page i: page, contents, image.
  const pageId = (i) => 3 + i * 3;
  const obj = (id, body) => {
    offsets[id] = size;
    put(`${id} 0 obj\n`);
    for (const part of [].concat(body)) put(part);
    put('\nendobj\n');
  };
  put('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  const kids = images.map((_, i) => `${pageId(i)} 0 R`).join(' ');
  obj(2, `<< /Type /Pages /Kids [${kids}] /Count ${n} >>`);
  const PW = 595.28;
  images.forEach((im, i) => {
    const ph = Math.round(PW * (im.h / im.w) * 100) / 100;
    const id = pageId(i);
    obj(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${ph}] /Resources << /XObject << /Im0 ${id + 2} 0 R >> /ProcSet [/PDF /ImageC] >> /Contents ${id + 1} 0 R >>`);
    const content = `q ${PW} 0 0 ${ph} 0 0 cm /Im0 Do Q`;
    obj(id + 1, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    obj(id + 2, [`<< /Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${im.bytes.length} >>\nstream\n`, im.bytes, '\nendstream']);
  });
  const xref = size;
  const total = 3 + n * 3;
  let table = `xref\n0 ${total}\n0000000000 65535 f \n`;
  for (let id = 1; id < total; id++) table += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  put(table);
  put(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Reordering pages: a grid of small pictures of the pages, dragged into a new order
// ---------------------------------------------------------------------------

const SORT_HOLD_MS = 260; // a finger held this long on a page picks it up; a quicker swipe scrolls
const SORT_SLOP = 10; // px a finger may move before the hold, still picking the page up

class PageSorter {
  constructor(view) {
    this.view = view;
    const root = view.contentEl;
    this.el = h(root, 'div', 'tg-sorter');
    const head = h(this.el, 'div', 'tg-sorter-head');
    h(head, 'div', 'tg-sorter-title', 'ページの並び替え');
    h(head, 'div', 'tg-sorter-hint', '指で長押ししてから動かすと移動（ペン・マウスはそのままドラッグ）。タップでそのページへ。');
    const undo = h(head, 'button', 'tg-sorter-btn');
    safeIcon(undo, ['undo-2', 'undo']);
    undo.setAttribute('aria-label', '元に戻す');
    undo.addEventListener('click', () => view.undo());
    this.undoBtn = undo;
    const done = h(head, 'button', 'mod-cta tg-sorter-done', '完了');
    done.addEventListener('click', () => view.closeSorter());
    this.grid = h(this.el, 'div', 'tg-sorter-grid');
    this.items = new Map(); // page -> { el, canvas, num, dirty, shown }
    this.press = null; // pointer down on a page, not yet a drag: { id, type, item, x, y, timer }
    this.drag = null; // { id, item, ghost, dx, dy, x, y, start }
    this.scrollFrame = 0;

    this.io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        const item = this.itemOfEl(en.target);
        if (!item) continue;
        item.shown = en.isIntersecting;
        if (item.shown && item.dirty) this.draw(item);
      }
    }, { root: this.grid, rootMargin: '300px 0px' });

    const g = this.grid;
    const on = (el, type, fn, opts) => view.registerDomEvent(el, type, fn, opts);
    on(g, 'pointerdown', (e) => this.onDown(e));
    on(g, 'pointermove', (e) => this.onMove(e));
    on(g, 'pointerup', (e) => this.onUp(e, false));
    on(g, 'pointercancel', (e) => this.onUp(e, true));
    on(g, 'contextmenu', (e) => e.preventDefault());
    // Touches stay here (not Obsidian's sidebar swipes); while a page is carried they do not scroll.
    for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
      on(this.el, type, (e) => {
        e.stopPropagation();
        if (type === 'touchmove' && e.cancelable && (this.drag || this.press)) {
          if (this.drag) e.preventDefault();
        }
      }, { passive: false });
    }
    this.refresh();
    // Shows the page being written on.
    const cur = this.items.get(view.doc.pages[view.current]);
    if (cur) setTimeout(() => cur.el.scrollIntoView({ block: 'center' }), 0);
  }

  destroy() {
    this.cancelPress();
    this.endDrag(true);
    this.io.disconnect();
    for (const item of this.items.values()) {
      item.canvas.width = 0;
      item.canvas.height = 0;
    }
    this.el.remove();
  }

  itemOfEl(el) {
    for (const item of this.items.values()) if (item.el === el) return item;
    return null;
  }

  /** Shows the pages in their present order; a page whose picture is already drawn keeps it. */
  refresh() {
    if (this.drag) this.endDrag(true);
    const pages = this.view.doc.pages;
    const keep = new Set(pages);
    for (const [page, item] of this.items) {
      if (keep.has(page)) continue;
      this.io.unobserve(item.el);
      item.el.remove();
      this.items.delete(page);
    }
    pages.forEach((page, i) => {
      let item = this.items.get(page);
      if (!item) {
        const el = this.el.ownerDocument.createElement('div');
        el.className = 'tg-thumb';
        const frame = h(el, 'div', 'tg-thumb-frame');
        const canvas = h(frame, 'canvas', 'tg-thumb-canvas');
        const num = h(el, 'div', 'tg-thumb-num');
        item = { page, el, canvas, num, dirty: true, shown: false };
        this.items.set(page, item);
        this.io.observe(el);
      }
      item.num.textContent = String(i + 1);
      item.el.classList.toggle('is-current', i === this.view.current);
      this.grid.appendChild(item.el); // in order; moving an element that is already there keeps it
    });
    this.refreshButtons();
  }

  refreshButtons() {
    this.undoBtn.classList.toggle('is-disabled', !this.view.undoStack.length);
  }

  /** The picture of `page` is drawn again (it changed). */
  markDirty(page) {
    const item = this.items.get(page);
    if (!item) return;
    item.dirty = true;
    if (item.shown) this.draw(item);
  }

  draw(item) {
    const frame = item.canvas.parentElement;
    const cssW = frame.clientWidth || 140;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(cssW * dpr));
    item.canvas.width = w;
    item.canvas.height = Math.round((w * PAGE_H) / PAGE_W);
    const ctx = item.canvas.getContext('2d');
    const k = w / PAGE_W;
    ctx.setTransform(k, 0, 0, k, 0, 0);
    drawPaper(ctx, item.page.bg);
    paintInk(ctx, item.page);
    item.dirty = false;
  }

  // ---- pointer ------------------------------------------------------------

  onDown(e) {
    if (this.drag || this.press) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const el = e.target instanceof Element ? e.target.closest('.tg-thumb') : null;
    const item = el ? this.itemOfEl(el) : null;
    if (!item) return;
    const press = { id: e.pointerId, type: e.pointerType, item, x: e.clientX, y: e.clientY, t: performance.now(), timer: 0 };
    this.press = press;
    item.el.classList.add('is-pressed');
    if (e.pointerType === 'touch') {
      press.timer = setTimeout(() => {
        if (this.press === press) this.startDrag(press, press.x, press.y);
      }, SORT_HOLD_MS);
    } else {
      // A pen or mouse carries the page as soon as it moves; it does not scroll the grid.
      e.preventDefault();
      try { this.grid.setPointerCapture(e.pointerId); } catch (err) { /* not capturable */ }
    }
  }

  cancelPress() {
    const p = this.press;
    if (!p) return;
    clearTimeout(p.timer);
    p.item.el.classList.remove('is-pressed');
    this.press = null;
  }

  onMove(e) {
    const p = this.press;
    if (p && p.id === e.pointerId) {
      const moved = Math.hypot(e.clientX - p.x, e.clientY - p.y);
      if (p.type === 'touch') {
        // Moved before the hold: this is a scroll.
        if (moved > SORT_SLOP) this.cancelPress();
      } else if (moved > 5) {
        this.startDrag(p, e.clientX, e.clientY);
      }
      return;
    }
    const d = this.drag;
    if (!d || d.id !== e.pointerId) return;
    e.preventDefault();
    d.x = e.clientX;
    d.y = e.clientY;
    this.placeGhost();
    this.dropAt(d.x, d.y);
    this.autoScroll();
  }

  onUp(e, cancelled) {
    const p = this.press;
    if (p && p.id === e.pointerId) {
      this.cancelPress();
      // A tap opens the page.
      if (!cancelled && performance.now() - p.t < 600 && Math.hypot(e.clientX - p.x, e.clientY - p.y) < SORT_SLOP) {
        const index = this.view.doc.pages.indexOf(p.item.page);
        this.view.closeSorter();
        if (index >= 0) this.view.goToPage(index);
      }
      return;
    }
    const d = this.drag;
    if (d && d.id === e.pointerId) this.endDrag(cancelled);
  }

  startDrag(press, x, y) {
    clearTimeout(press.timer);
    this.press = null;
    const item = press.item;
    item.el.classList.remove('is-pressed');
    try { this.grid.setPointerCapture(press.id); } catch (err) { /* touches are captured already */ }
    const r = item.el.getBoundingClientRect();
    const body = this.el.getBoundingClientRect();
    const ghost = h(this.el, 'div', 'tg-thumb tg-thumb-ghost');
    ghost.style.width = `${r.width}px`;
    const frame = h(ghost, 'div', 'tg-thumb-frame');
    const c = h(frame, 'canvas', 'tg-thumb-canvas');
    c.width = item.canvas.width || 1;
    c.height = item.canvas.height || 1;
    if (item.canvas.width) c.getContext('2d').drawImage(item.canvas, 0, 0);
    h(ghost, 'div', 'tg-thumb-num', item.num.textContent);
    item.el.classList.add('is-placeholder');
    this.drag = {
      id: press.id, item, ghost, x, y,
      dx: x - r.left, dy: y - r.top, bx: body.left, by: body.top,
      start: this.view.doc.pages.slice(),
    };
    this.placeGhost();
    if (navigator.vibrate) {
      try { navigator.vibrate(10); } catch (err) { /* not offered */ }
    }
  }

  placeGhost() {
    const d = this.drag;
    d.ghost.style.transform = `translate(${d.x - d.dx - d.bx}px, ${d.y - d.dy - d.by}px) scale(1.06)`;
  }

  /** Moves the carried page to where the pointer is; the others slide out of its way. */
  dropAt(x, y) {
    const d = this.drag;
    const els = Array.from(this.grid.children).filter((el) => el.classList.contains('tg-thumb'));
    const from = els.indexOf(d.item.el);
    let target = -1;
    for (let i = 0; i < els.length; i++) {
      if (els[i] === d.item.el) continue;
      const r = els[i].getBoundingClientRect();
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      // Over the left half of a page: before it; over the right half: after it.
      const before = x < r.left + r.width / 2;
      target = before ? i : i + 1;
      if (target > from) target--;
      break;
    }
    if (target < 0) {
      // Below the last page: to the end.
      const last = els[els.length - 1];
      if (last && last !== d.item.el) {
        const r = last.getBoundingClientRect();
        if (y > r.bottom || (y > r.top && x > r.right)) target = els.length - 1;
      }
    }
    if (target < 0 || target === from) return;
    // FLIP: the pages slide from where they were to where they are now.
    const before = new Map(els.map((el) => [el, el.getBoundingClientRect()]));
    const rest = els.filter((el) => el !== d.item.el);
    const ref = rest[target] || null;
    this.grid.insertBefore(d.item.el, ref);
    for (const el of els) {
      const a = before.get(el);
      const b = el.getBoundingClientRect();
      const tx = a.left - b.left;
      const ty = a.top - b.top;
      if (!tx && !ty) continue;
      el.style.transition = 'none';
      el.style.transform = `translate(${tx}px, ${ty}px)`;
    }
    void this.grid.offsetWidth;
    for (const el of els) {
      if (!el.style.transform) continue;
      el.style.transition = '';
      el.style.transform = '';
    }
    this.renumber();
  }

  renumber() {
    let n = 0;
    for (const el of this.grid.children) {
      const item = this.itemOfEl(el);
      if (item) item.num.textContent = String(++n);
    }
    const d = this.drag;
    if (d) d.ghost.querySelector('.tg-thumb-num').textContent = d.item.num.textContent;
  }

  /** Near the top or bottom edge, the grid scrolls while a page is carried. */
  autoScroll() {
    if (this.scrollFrame) return;
    const step = () => {
      this.scrollFrame = 0;
      const d = this.drag;
      if (!d) return;
      const r = this.grid.getBoundingClientRect();
      const edge = Math.min(80, r.height / 4);
      let v = 0;
      if (d.y < r.top + edge) v = -(r.top + edge - d.y) / edge;
      else if (d.y > r.bottom - edge) v = (d.y - (r.bottom - edge)) / edge;
      if (!v) return;
      const top = this.grid.scrollTop;
      this.grid.scrollTop = top + clamp(v, -1, 1) * 18;
      if (this.grid.scrollTop !== top) this.dropAt(d.x, d.y);
      this.scrollFrame = requestAnimationFrame(step);
    };
    this.scrollFrame = requestAnimationFrame(step);
  }

  endDrag(cancelled) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    cancelAnimationFrame(this.scrollFrame);
    this.scrollFrame = 0;
    d.ghost.remove();
    d.item.el.classList.remove('is-placeholder');
    const order = [];
    for (const el of this.grid.children) {
      const item = this.itemOfEl(el);
      if (item) order.push(item.page);
    }
    const same = order.length === d.start.length && order.every((p, i) => p === d.start[i]);
    const pages = this.view.doc.pages;
    if (cancelled || same || pages.length !== d.start.length || d.start.some((p, i) => p !== pages[i])) {
      // Put back as it was (also when the pages changed meanwhile, by a sync).
      this.refresh();
      return;
    }
    this.view.reorderPages(order);
  }
}

class TegakiView extends TextFileView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    // Not plain text: when the file changes on disk (a sync) while strokes here are unsaved, Obsidian
    // would otherwise merge the whole JSON as text, which is slow on a large note and can break it.
    // setViewData merges the strokes itself instead.
    this.isPlaintext = false;
    this.doc = { pages: [newPage(plugin.settings.template)] };
    this.brokenText = null; // the file's text when it could not be read; saving is then disabled
    this.zoom = 1;
    this.pages = []; // { el, canvas, dirty }
    this.current = 0;
    this.undoStack = [];
    this.redoStack = [];
    this.active = null; // stroke, erasing or text drag in progress
    this.textEdit = null; // text being typed: { page, index, item, data, el }
    this.hiddenText = null; // text left out of its page while it is dragged
    this.sel = null; // lasso selection: { page, strokes, texts, images }
    this.region = null; // range selected with the crop tool: { page, x0, y0, x1, y1 } in page units
    this.hide = null; // selected items left out of their page while they are moved
    this.penDown = false;
    this.touches = new Map(); // fingers that pan or zoom
    this.ignored = new Set(); // touches to leave alone until they lift (a resting palm)
    this.gesture = null;
    this.inertia = 0;
    this.frame = 0;
    this.visibleFrame = 0;
    this.renderTimer = 0;
    this.popKind = null;
    this.built = false;
    this.slotPad = 0;
    this.lockPage = null; // turning pages, zoomed in: the page the view may not leave
    this.snapTimer = 0;
    this.lastWheelTurn = 0;
    this.panStart = 0; // scrollLeft when the fingers came down

    this.scope = new Scope(this.app.scope);
    this.scope.register(['Mod'], 'z', () => {
      if (this.textEdit) return true; // the text box has its own undo
      this.undo();
      return false;
    });
    this.scope.register(['Mod', 'Shift'], 'z', () => {
      if (this.textEdit) return true;
      this.redo();
      return false;
    });
    this.scope.register(['Mod'], 'x', () => {
      if (this.textEdit || !this.sel) return true;
      this.cutSel();
      return false;
    });
    this.scope.register(['Mod'], 'c', () => {
      if (this.textEdit || !this.sel) return true;
      this.copySel(true);
      return false;
    });
    this.scope.register(['Mod'], 'v', () => {
      if (this.textEdit || !this.plugin.clip) return true;
      this.paste();
      return false;
    });
  }

  getViewType() { return VIEW_TYPE; }
  getIcon() { return 'pen-tool'; }
  getDisplayText() { return this.file ? this.file.basename : '手書きノート'; }

  get settings() { return this.plugin.settings; }

  // ---- file ---------------------------------------------------------------

  getViewData() {
    if (this.brokenText != null) return this.brokenText;
    // Text still being typed is saved too, without closing its box.
    const ed = this.textEdit;
    const pending = ed ? this.editedTexts(ed) : null;
    return serializeDoc(this.doc, (pg) => (pending && pg === ed.page ? pending : pg.texts));
  }

  setViewData(data, clear) {
    // The file changed on disk while open (a sync from another device): what is already shown is left alone.
    const reload = !clear && this.built && this.brokenText == null;
    if (reload && data === this.getViewData()) return;
    // A pen stroke in progress carries on onto the new content instead of being dropped.
    const a = this.active;
    if (!(reload && a && a.stroke && !a.snap && !a.frozen)) this.cancelStroke();
    this.sel = null;
    this.refreshSelBar();
    // Text being typed stays open across a sync; it is moved onto the new content further down.
    const keepEdit = reload ? this.textEdit : null;
    if (this.textEdit && !keepEdit) {
      this.textEdit.el.remove();
      this.textEdit.grip.remove();
      if (this.textEdit.sizer) this.textEdit.sizer.remove();
      this.textEdit = null;
    }
    const old = this.doc;
    const wasBroken = this.brokenText != null;
    try {
      this.doc = parseDoc(data, this.settings.template);
      this.brokenText = null;
    } catch (err) {
      this.doc = { pages: [] };
      this.brokenText = data;
      new Notice(`手書きノートを読み込めませんでした: ${errorMessage(err)}`);
    }
    if (clear) {
      this.undoStack = [];
      this.redoStack = [];
    }
    const dropEdit = () => {
      if (!keepEdit) return;
      keepEdit.el.remove();
      keepEdit.grip.remove();
      if (keepEdit.sizer) keepEdit.sizer.remove();
      if (this.textEdit === keepEdit) this.textEdit = null;
    };
    if (!this.built) {
      dropEdit();
      return;
    }
    if (!reload || this.brokenText != null || wasBroken) {
      dropEdit();
      this.rebuildPages(clear);
      return;
    }
    // Strokes made here and not saved yet are kept next to the other device's.
    if (this.dirty && mergeDocs(this.doc, old)) this.requestSave();
    // Pages that did not change keep their objects (and undo) and are not drawn again, also when
    // they were moved to another place (the pages were reordered on the other device); on the
    // others, the strokes that were already there keep what was worked out for drawing them.
    const keys = new Map(old.pages.map((p) => [p, pageKey(p)]));
    const sameIdOf = matchPages(old.pages, this.doc.pages);
    const used = new Set();
    this.doc.pages.forEach((pg, i) => {
      const key = pageKey(pg);
      let same = sameIdOf[i];
      if (!same || used.has(same) || keys.get(same) !== key) {
        same = null;
        // The same content somewhere else (a file whose pages had no id yet): the nearest one.
        let bestD = Infinity;
        old.pages.forEach((p, j) => {
          if (used.has(p) || keys.get(p) !== key) return;
          if (Math.abs(j - i) < bestD) {
            bestD = Math.abs(j - i);
            same = p;
          }
        });
      }
      if (same) {
        used.add(same);
        same.id = pg.id;
        this.doc.pages[i] = same;
      } else {
        reuseStrokes(pg, sameIdOf[i] || old.pages[i]);
      }
    });
    const changed = [];
    this.doc.pages.forEach((pg, i) => {
      if (old.pages[i] !== pg) changed.push(i);
    });
    // A stroke being drawn whose page was moved away by the other device is dropped.
    if (a && this.active === a && a.stroke && old.pages[a.page] && this.doc.pages[a.page] && old.pages[a.page].id !== this.doc.pages[a.page].id) {
      this.cancelStroke();
    }
    if (this.pages.length !== this.doc.pages.length) {
      dropEdit();
      this.rebuildPages(false);
      return;
    }
    if (keepEdit) this.moveEdit(keepEdit, old);
    changed.forEach((i) => this.markDirty(i));
    if (this.sorter) this.sorter.refresh();
    this.refreshToolbar();
  }

  /** After a sync, points the open text box at the same text in the new content. */
  moveEdit(ed, old) {
    // The page the box is on, which another device may have moved to another place.
    const was = old && old.pages[ed.index];
    const at = was ? this.doc.pages.findIndex((p) => p.id === was.id) : -1;
    if (at >= 0 && at !== ed.index && this.pages[at]) {
      ed.index = at;
      const host = this.pages[at].el;
      host.appendChild(ed.el);
      host.appendChild(ed.grip);
      if (ed.sizer) host.appendChild(ed.sizer);
      this.placeEditor();
    }
    const page = this.doc.pages[ed.index];
    if (!page) return;
    if (page !== ed.page) {
      const at = (tx) => Math.round(tx.x * 10) === Math.round(ed.data.x * 10) && Math.round(tx.y * 10) === Math.round(ed.data.y * 10);
      // The same text, or the version of it saved from this box before (sent here and back).
      ed.item = (ed.item && page.texts.find((tx) => at(tx) && tx.t === ed.item.t)) || page.texts.find(at) || null;
      ed.page = page;
    } else if (ed.item && !page.texts.includes(ed.item)) {
      ed.item = null;
    }
  }

  clear() {
    this.doc = { pages: [] };
    this.brokenText = null;
    this.undoStack = [];
    this.redoStack = [];
  }

  changed() {
    if (this.brokenText == null) this.requestSave();
    this.refreshToolbar();
  }

  // ---- DOM ----------------------------------------------------------------

  async onOpen() {
    const root = this.contentEl;
    root.textContent = '';
    root.classList.add('tg-view');
    this.toolbarEl = h(root, 'div', 'tg-toolbar');
    this.bodyEl = h(root, 'div', 'tg-body');
    this.scroller = h(this.bodyEl, 'div', 'tg-scroller');
    this.pagesEl = h(this.scroller, 'div', 'tg-pages');
    this.overlay = h(this.bodyEl, 'canvas', 'tg-overlay');
    this.popover = h(this.bodyEl, 'div', 'tg-popover');
    this.popover.hidden = true;
    this.buildSelBar();
    this.imgHook = (path) => {
      this.doc.pages.forEach((page, i) => {
        if (page.images.some((im) => im.p === path)) this.markDirty(i);
      });
    };
    imageHooks.add(this.imgHook);
    this.buildToolbar();

    const sc = this.scroller;
    this.registerDomEvent(sc, 'pointerdown', (e) => this.onPointerDown(e));
    this.registerDomEvent(sc, 'pointermove', (e) => this.onPointerMove(e));
    this.registerDomEvent(sc, 'pointerup', (e) => this.onPointerUp(e));
    this.registerDomEvent(sc, 'pointercancel', (e) => this.onPointerUp(e));
    this.registerDomEvent(sc, 'scroll', () => {
      this.clampPaged();
      this.visibleSoon();
      // Scrolling that stops between two pages settles on one of them.
      clearTimeout(this.snapTimer);
      if (this.horizontal) this.snapTimer = setTimeout(() => this.snapPage(0), 160);
    });
    this.registerDomEvent(sc, 'contextmenu', (e) => e.preventDefault());
    this.registerDomEvent(sc, 'wheel', (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        this.setZoom(this.zoom * Math.exp(-e.deltaY * 0.01), e.clientX, e.clientY);
      } else if (this.horizontal && this.zoom <= 1 && Math.abs(e.deltaY) > Math.abs(e.deltaX) && sc.scrollHeight <= sc.clientHeight + 1) {
        // Turning pages: when the page fits the view, the wheel turns one page at a time.
        e.preventDefault();
        if (performance.now() - this.lastWheelTurn > 350) {
          this.lastWheelTurn = performance.now();
          this.goToPage(this.current + (e.deltaY > 0 ? 1 : -1));
        }
      }
    }, { passive: false });
    // Keep strokes from reaching Obsidian's own swipe gestures (sidebars, pull-down menu).
    const native = (e) => e.target instanceof Element && (this.popover.contains(e.target) || !!e.target.closest('.tg-textedit'));
    for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
      this.registerDomEvent(this.bodyEl, type, (e) => {
        e.stopPropagation();
        if (type === 'touchmove' && e.cancelable && !native(e)) e.preventDefault();
      }, { passive: false });
    }
    this.registerDomEvent(this.bodyEl, 'gesturestart', (e) => e.preventDefault());
    this.registerDomEvent(root, 'pointerdown', (e) => {
      if (this.popKind && !this.popover.contains(e.target) && !e.target.closest('.tg-btn')) this.closePopover();
    });

    this.resizeObserver = new ResizeObserver(() => this.onResize());
    this.resizeObserver.observe(this.scroller);
    this.built = true;
    this.rebuildPages(true);
  }

  async onClose() {
    this.closeSorter();
    this.cancelStroke();
    imageHooks.delete(this.imgHook);
    this.stopInertia();
    if (this.resizeObserver) this.resizeObserver.disconnect();
    clearTimeout(this.renderTimer);
    cancelAnimationFrame(this.frame);
    cancelAnimationFrame(this.visibleFrame);
    this.pages.forEach((pg) => {
      pg.canvas.width = 0;
      pg.canvas.height = 0;
    });
    this.built = false;
  }

  onResize() {
    if (!this.built) return;
    this.layout();
    const dpr = window.devicePixelRatio || 1;
    this.overlay.width = Math.round(this.scroller.clientWidth * dpr);
    this.overlay.height = Math.round(this.scroller.clientHeight * dpr);
    if (this.horizontal) this.scrollToPage(this.current);
    this.visibleSoon();
    this.renderSoon();
  }

  rebuildPages(toStart) {
    const top = this.scroller.scrollTop;
    const left = this.scroller.scrollLeft;
    this.pagesEl.textContent = '';
    this.pages = [];
    if (this.brokenText != null) {
      h(this.pagesEl, 'div', 'tg-error', 'このファイルは手書きノートとして読み込めませんでした。内容は変更されません。');
    }
    this.doc.pages.forEach(() => {
      const el = h(this.pagesEl, 'div', 'tg-page');
      const canvas = h(el, 'canvas', 'tg-canvas');
      canvas.width = 0;
      canvas.height = 0;
      this.pages.push({ el, canvas, dirty: true });
    });
    this.layout();
    this.lockPage = this.horizontal && this.zoom > 1 ? clamp(this.current, 0, Math.max(0, this.pages.length - 1)) : null;
    this.scroller.scrollTop = toStart ? 0 : top;
    this.scroller.scrollLeft = toStart ? 0 : left;
    this.clampPaged();
    this.updateVisible();
    this.refreshToolbar();
    if (this.sorter) this.sorter.refresh();
  }

  /** CSS pixels per page unit. */
  unitPx() {
    return this.pageWidth / PAGE_W;
  }

  get horizontal() {
    return this.settings.scrollDir === 'horizontal';
  }

  layout() {
    // First, so that the sizes below are measured without the scrollbars this mode hides.
    this.scroller.classList.toggle('is-paged', this.horizontal);
    const w = this.scroller.clientWidth - 24;
    // Side by side, a whole page fits the height of the view; stacked, it fills the width.
    const base = this.horizontal ? Math.min(w, ((this.scroller.clientHeight - 24) * PAGE_W) / PAGE_H) : w;
    this.pageWidth = Math.round(clamp(base, 200, 1100) * this.zoom);
    // Turning pages: every page sits in the middle of a slot at least as wide as the view.
    this.slotPad = this.horizontal ? Math.max(12, Math.round((this.scroller.clientWidth - this.pageWidth) / 2)) : 0;
    this.pagesEl.style.setProperty('--tg-page-w', `${this.pageWidth}px`);
    this.pagesEl.style.setProperty('--tg-slot-pad', `${this.slotPad}px`);
    this.pagesEl.classList.toggle('is-horizontal', this.horizontal);
    this.placeEditor();
  }

  visibleSoon() {
    if (this.sel) this.liveSoon();
    if (this.visibleFrame) return;
    this.visibleFrame = requestAnimationFrame(() => {
      this.visibleFrame = 0;
      this.updateVisible();
    });
  }

  /** Pages near the viewport own a canvas; the others give their memory back. */
  updateVisible() {
    if (!this.built) return;
    const view = this.scroller.getBoundingClientRect();
    const mx = view.width * 0.5;
    const my = view.height * 0.5;
    let best = this.current;
    let bestOverlap = 0;
    this.pages.forEach((pg, i) => {
      const r = pg.el.getBoundingClientRect();
      const near = r.bottom > view.top - my && r.top < view.bottom + my && r.right > view.left - mx && r.left < view.right + mx;
      if (near) {
        if (!pg.canvas.width || pg.dirty) this.renderPage(i);
        else if (pg.area) {
          const area = pg.area;
          pg.area = null;
          this.repaintArea(i, area);
        }
      } else if (pg.canvas.width) {
        pg.canvas.width = 0;
        pg.canvas.height = 0;
        pg.area = null;
      }
      const ox = Math.min(r.right, view.right) - Math.max(r.left, view.left);
      const oy = Math.min(r.bottom, view.bottom) - Math.max(r.top, view.top);
      const overlap = ox > 0 && oy > 0 ? ox * oy : 0;
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        best = i;
      }
    });
    best = clamp(best, 0, Math.max(0, this.pages.length - 1));
    if (best !== this.current) {
      this.current = best;
      this.refreshToolbar();
    }
  }

  /** Re-renders the visible pages at the resolution of the current zoom, once zooming settles. */
  renderSoon() {
    clearTimeout(this.renderTimer);
    this.renderTimer = setTimeout(() => {
      const target = this.backingWidth();
      this.pages.forEach((pg, i) => {
        if (pg.canvas.width && pg.canvas.width !== target) this.renderPage(i);
      });
    }, 180);
  }

  backingWidth() {
    return Math.min(MAX_BACKING, Math.max(1, Math.round(this.pageWidth * (window.devicePixelRatio || 1))));
  }

  /** Draws the page; with `area` ([x0, y0, x1, y1] in page units) only what lies in it is drawn. */
  paintPage(ctx, page, area) {
    const hide = this.hide;
    drawPaper(ctx, page.bg);
    drawImages(ctx, area ? { images: page.images.filter((im) => boxesMeet(area, [im.x, im.y, im.x + im.w, im.y + im.h])) } : page, hide);
    for (const st of page.strokes) {
      if (hide && hide.has(st)) continue;
      if (area && !boxesMeet(area, strokeArea(st))) continue;
      drawStroke(ctx, st, false);
    }
    for (const tx of page.texts) {
      if (tx === this.hiddenText || (hide && hide.has(tx)) || (this.textEdit && this.textEdit.item === tx)) continue;
      if (area) {
        const size = textBox(tx);
        const pad = 8 + tx.s * 0.5;
        if (!boxesMeet(area, [tx.x - pad, tx.y - pad, tx.x + size.w + pad * 2, tx.y + size.h + pad])) continue;
      }
      drawText(ctx, tx, 0, 0);
    }
  }

  renderPage(i) {
    const pg = this.pages[i];
    const page = this.doc.pages[i];
    if (!pg || !page) return;
    const w = this.backingWidth();
    pg.canvas.width = w;
    pg.canvas.height = Math.round((w * PAGE_H) / PAGE_W);
    const ctx = pg.canvas.getContext('2d');
    const k = w / PAGE_W;
    ctx.setTransform(k, 0, 0, k, 0, 0);
    this.paintPage(ctx, page);
    pg.dirty = false;
    pg.area = null;
  }

  /** Draws again only the part of the page in `area`, which is much quicker on a full page. */
  repaintArea(i, area) {
    const pg = this.pages[i];
    const page = this.doc.pages[i];
    if (!pg || !page || !pg.canvas.width) return;
    const k = pg.canvas.width / PAGE_W;
    // Whole device pixels, so that the edge of the redrawn part does not show.
    const x0 = Math.max(0, Math.floor(area[0] * k) - 2);
    const y0 = Math.max(0, Math.floor(area[1] * k) - 2);
    const x1 = Math.min(pg.canvas.width, Math.ceil(area[2] * k) + 2);
    const y1 = Math.min(pg.canvas.height, Math.ceil(area[3] * k) + 2);
    if (x1 <= x0 || y1 <= y0) return;
    const ctx = pg.canvas.getContext('2d');
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.beginPath();
    ctx.rect(x0, y0, x1 - x0, y1 - y0);
    ctx.clip();
    ctx.setTransform(k, 0, 0, k, 0, 0);
    this.paintPage(ctx, page, [x0 / k, y0 / k, x1 / k, y1 / k]);
    ctx.restore();
  }

  /** The page is drawn again before it is next shown; with `area`, only that part of it. */
  markDirty(i, area) {
    const pg = this.pages[i];
    if (!pg) return;
    if (area && pg.canvas.width && !pg.dirty) pg.area = unionBox(pg.area, area);
    else pg.dirty = true;
    this.visibleSoon();
    if (this.sorter) this.sorter.markDirty(this.doc.pages[i]);
  }

  // ---- toolbar ------------------------------------------------------------

  buildToolbar() {
    const bar = this.toolbarEl;
    bar.textContent = '';
    const button = (icons, label, onClick) => {
      const el = h(bar, 'div', 'clickable-icon tg-btn');
      el.setAttribute('aria-label', label);
      safeIcon(el, icons);
      el.addEventListener('click', (e) => onClick(e, el));
      return el;
    };
    const sep = () => h(bar, 'div', 'tg-sep');

    this.undoBtn = button(['undo-2', 'undo'], '元に戻す', () => this.undo());
    this.redoBtn = button(['redo-2', 'redo'], 'やり直す', () => this.redo());
    sep();
    this.toolBtns = {};
    for (const key of Object.keys(TOOLS)) {
      this.toolBtns[key] = button(TOOLS[key].icons, TOOLS[key].name, (e, el) => {
        if (this.settings.tool === key) {
          this.openToolPopover(key, el);
          return;
        }
        this.closePopover();
        this.commitText();
        if (key !== 'lasso') this.clearSel();
        if (key !== 'crop') this.clearRegion();
        this.settings.tool = key;
        this.refreshSelBar();
        if (PENS.includes(key) || key === 'text') this.settings.lastPen = key;
        this.autoShapeFor(key);
        this.plugin.saveSoon();
        this.refreshToolbar();
      });
    }
    this.shapeBtn = button(['shapes', 'square'], '図形補正（オンのとき、書いた線を直線・矢印・図形に整える）', () => {
      this.settings.shapeAssist = !this.settings.shapeAssist;
      this.plugin.saveSoon();
      this.refreshToolbar();
    });
    sep();
    this.colorBtn = h(bar, 'div', 'clickable-icon tg-btn tg-color-btn');
    this.colorBtn.setAttribute('aria-label', 'ペンと文字の色');
    this.colorDot = h(this.colorBtn, 'span', 'tg-color-dot');
    this.colorBtn.addEventListener('click', () => this.openColorPopover(this.colorBtn));
    button(['sliders-horizontal', 'settings'], '選択中のツールの設定', (e, el) => this.openToolPopover(this.settings.tool, el));

    h(bar, 'div', 'tg-spacer');
    this.fingerBtn = button(['hand', 'pointer'], '指で描く（オフのとき、指はスクロールと拡大縮小）', () => {
      this.settings.fingerDraw = !this.settings.fingerDraw;
      this.plugin.saveSoon();
      this.refreshToolbar();
    });
    this.zoomOutBtn = button(['zoom-out', 'minus'], '縮小', () => this.zoomBy(1 / 1.25));
    this.zoomLabel = h(bar, 'div', 'tg-label tg-btn');
    this.zoomLabel.setAttribute('aria-label', '100% に戻す');
    this.zoomLabel.addEventListener('click', () => this.zoomBy(1 / this.zoom));
    button(['zoom-in', 'plus'], '拡大', () => this.zoomBy(1.25));
    sep();
    button(['chevron-left', 'arrow-left'], '前のページ', () => this.goToPage(this.current - 1));
    this.pageLabel = h(bar, 'div', 'tg-label tg-btn');
    this.pageLabel.setAttribute('aria-label', 'ページの並び替え');
    this.pageLabel.addEventListener('click', () => this.openSorter());
    button(['chevron-right', 'arrow-right'], '次のページ', () => this.goToPage(this.current + 1));
    button(['file-plus-2', 'file-plus', 'plus'], 'ページを追加', () => this.addPage());
    button(['layout-grid', 'grid', 'list-ordered'], 'ページの並び替え', () => this.openSorter());
    button(['image-plus', 'image'], '画像・写真・PDFをページに挿入', (e) => this.openImageMenu(e));
    button(['file-output', 'share', 'upload'], '手書きをノートに挿入', (e) => {
      this.closePopover();
      const menu = new Menu();
      if (this.region) menu.addItem((item) => item.setTitle('選択した範囲をノートに挿入').setIcon('crop').onClick(() => this.insertSelIntoNote()));
      if (this.region) menu.addItem((item) => item.setTitle('選択した範囲の埋め込みをコピー').setIcon('link').onClick(() => this.copySelEmbed()));
      menu.addItem((item) => item.setTitle('このページをノートに挿入').setIcon('image-plus').onClick(() => this.insertIntoNote(false)));
      menu.addItem((item) => item.setTitle('すべてのページをノートに挿入').setIcon('images').onClick(() => this.insertIntoNote(true)));
      menu.showAtMouseEvent(e);
    });
    button(['more-horizontal', 'more-vertical'], 'メニュー', (e) => this.openMenu(e));
    this.refreshToolbar();
  }

  /**
   * With the highlighter's "自動で図形補正" on, choosing the highlighter turns shape correction on
   * and choosing another pen turns it off. The eraser, lasso and text leave it as it is.
   */
  autoShapeFor(key) {
    const s = this.settings;
    if (!s.tools.marker.autoShape || !PENS.includes(key)) return;
    s.shapeAssist = key === 'marker';
  }

  /** The tool whose color the color button shows and changes. */
  colorTool() {
    const s = this.settings;
    return s.tool === 'eraser' || s.tool === 'lasso' || s.tool === 'crop' ? s.lastPen : s.tool;
  }

  refreshToolbar() {
    if (!this.toolbarEl || !this.undoBtn) return;
    const s = this.settings;
    for (const key of Object.keys(this.toolBtns)) this.toolBtns[key].classList.toggle('is-active', s.tool === key);
    this.shapeBtn.classList.toggle('is-active', s.shapeAssist);
    this.fingerBtn.classList.toggle('is-active', s.fingerDraw);
    this.undoBtn.classList.toggle('is-disabled', !this.undoStack.length);
    this.redoBtn.classList.toggle('is-disabled', !this.redoStack.length);
    this.colorDot.style.backgroundColor = s.tools[this.colorTool()].color;
    this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
    this.zoomOutBtn.classList.toggle('is-disabled', this.zoom <= MIN_ZOOM);
    this.pageLabel.textContent = this.pages.length ? `${this.current + 1} / ${this.pages.length}` : '';
    if (this.sorter) this.sorter.refreshButtons();
  }

  openMenu(e) {
    this.closePopover();
    const menu = new Menu();
    const page = this.doc.pages[this.current];
    for (const key of Object.keys(TEMPLATES)) {
      menu.addItem((item) => item.setTitle(`用紙: ${TEMPLATES[key]}`).setChecked(!!page && page.bg === key)
        .onClick(() => this.setTemplate(key)));
    }
    menu.addSeparator();
    for (const key of Object.keys(SCROLL_DIRS)) {
      menu.addItem((item) => item.setTitle(`ページの並び: ${SCROLL_DIRS[key]}`).setChecked(this.settings.scrollDir === key)
        .onClick(() => this.setScrollDir(key)));
    }
    menu.addSeparator();
    if (this.region) menu.addItem((item) => item.setTitle('選択した範囲をノートに挿入').setIcon('crop').onClick(() => this.insertSelIntoNote()));
    if (this.region) menu.addItem((item) => item.setTitle('選択した範囲の埋め込みをコピー').setIcon('link').onClick(() => this.copySelEmbed()));
    menu.addItem((item) => item.setTitle('このページをノートに挿入').setIcon('image-plus').onClick(() => this.insertIntoNote(false)));
    menu.addItem((item) => item.setTitle('すべてのページをノートに挿入').setIcon('images').onClick(() => this.insertIntoNote(true)));
    menu.addItem((item) => item.setTitle('このページを画像として保存').setIcon('image').onClick(() => this.exportPage()));
    menu.addItem((item) => item.setTitle('PDF として出力').setIcon('file-output').onClick(() => this.exportPdf()));
    menu.addItem((item) => item.setTitle('ページの並び替え').setIcon('layout-grid').onClick(() => this.openSorter()));
    menu.addItem((item) => item.setTitle('このページを削除').setIcon('trash').onClick(() => this.deletePage()));
    menu.showAtMouseEvent(e);
  }

  setScrollDir(dir) {
    if (this.settings.scrollDir === dir) return;
    const index = this.current;
    this.settings.scrollDir = dir;
    this.plugin.saveSoon();
    this.applyScrollDir(index);
  }

  /** Lays the pages out again after the scroll direction changed, staying on the same page. */
  applyScrollDir(index) {
    this.layout();
    this.lockPage = this.horizontal && this.zoom > 1 ? index : null;
    this.scroller.scrollLeft = 0;
    this.scroller.scrollTop = 0;
    this.scrollToPage(index);
    this.clampPaged();
    this.renderSoon();
  }

  // ---- popovers -----------------------------------------------------------

  openPopover(kind, anchor, build) {
    if (this.popKind === kind) {
      this.closePopover();
      return;
    }
    this.closePopover();
    this.popKind = kind;
    this.popAnchor = anchor;
    this.popBuild = build;
    this.popover.hidden = false;
    this.fillPopover();
  }

  fillPopover() {
    const pop = this.popover;
    pop.textContent = '';
    this.popBuild(pop);
    const body = this.bodyEl.getBoundingClientRect();
    const anchor = this.popAnchor.getBoundingClientRect();
    pop.style.left = `${clamp(anchor.left - body.left, 6, Math.max(6, body.width - pop.offsetWidth - 6))}px`;
  }

  closePopover() {
    this.popKind = null;
    this.popover.hidden = true;
    this.popover.textContent = '';
  }

  slider(parent, label, hint, min, max, value, onInput) {
    const row = h(parent, 'div', 'tg-slider');
    const head = h(row, 'div', 'tg-slider-head');
    h(head, 'span', 'tg-slider-name', label);
    const out = h(head, 'span', 'tg-slider-value', String(value));
    const input = h(row, 'input');
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.step = '1';
    input.value = String(value);
    input.addEventListener('input', () => {
      out.textContent = input.value;
      onInput(Number(input.value));
    });
    if (hint) h(row, 'div', 'tg-slider-hint', hint);
  }

  openToolPopover(tool, anchor) {
    if (!this.settings.tools[tool]) return;
    this.openPopover(`tool:${tool}`, anchor, (pop) => {
      const cfg = this.settings.tools[tool];
      h(pop, 'div', 'tg-pop-title', tool === 'lasso' ? '投げ縄選択' : TOOLS[tool].name);

      if (tool === 'lasso') {
        h(pop, 'div', 'tg-slider-hint', '囲んだときに選ぶものを切り替えます。');
        const kinds = h(pop, 'div', 'tg-segment');
        for (const [key, label] of [['ink', '手書き'], ['text', '文字'], ['image', '画像']]) {
          const b = h(kinds, 'button', cfg[key] ? 'is-active' : '', label);
          b.addEventListener('click', () => {
            cfg[key] = !cfg[key];
            if (!cfg.ink && !cfg.text && !cfg.image) cfg[key] = true; // at least one
            this.plugin.saveSoon();
            this.fillPopover();
          });
        }
        const only = h(pop, 'div', 'tg-segment');
        for (const [key, label] of [['ink', '手書きだけ'], ['text', '文字だけ'], ['image', '画像だけ'], ['all', 'すべて']]) {
          const b = h(only, 'button', '', label);
          b.addEventListener('click', () => {
            for (const k of ['ink', 'text', 'image']) cfg[k] = key === 'all' || k === key;
            this.plugin.saveSoon();
            this.fillPopover();
          });
        }
        return;
      }

      if (tool === 'eraser') {
        const modes = h(pop, 'div', 'tg-segment');
        for (const key of Object.keys(ERASER_MODES)) {
          const b = h(modes, 'button', cfg.mode === key ? 'is-active' : '', ERASER_MODES[key].name);
          b.addEventListener('click', () => {
            cfg.mode = key;
            this.plugin.saveSoon();
            this.fillPopover();
          });
        }
        const mode = ERASER_MODES[cfg.mode];
        h(pop, 'div', 'tg-slider-hint', mode.hint);
        this.slider(pop, '大きさ', '', mode.min, mode.max, cfg[cfg.mode], (v) => {
          cfg[cfg.mode] = v;
          this.plugin.saveSoon();
        });
        return;
      }

      if (tool === 'text') {
        const ed = this.textEdit;
        if (ed) {
          this.slider(pop, '編集中のテキストボックスの文字の大きさ', '', TEXT_SIZES[0], TEXT_SIZES[TEXT_SIZES.length - 1], ed.data.s, (v) => {
            if (this.textEdit === ed) this.setEditSize(ed, v);
          });
        }
        this.slider(pop, ed ? '新しく入力する文字の大きさ' : '文字の大きさ', '', 10, 120, cfg.size, (v) => {
          cfg.size = v;
          this.plugin.saveSoon();
        });
        h(pop, 'div', 'tg-slider-hint', 'テキストボックスごとの大きさは、入力中に枠の上の A− / A+ でも変えられます（Ctrl+Shift+< / >）。マークダウン記法（# 見出し、- 箇条書き、**太字** など）も使えます。');
        h(pop, 'div', 'tg-slider-hint', 'ページをタップして入力します。入力済みの文字はタップで編集、ドラッグで移動でき、空にすると消えます。');
        return;
      }

      const preview = h(pop, 'canvas', 'tg-preview');
      const update = () => {
        this.drawPreview(preview, tool);
        this.plugin.saveSoon();
      };
      const set = (key) => (v) => {
        cfg[key] = v;
        update();
      };
      this.slider(pop, '太さ', '', TOOLS[tool].min, TOOLS[tool].max, cfg.width, set('width'));
      this.slider(pop, 'ペン先のシャープさ', '書き始めと書き終わりが細く尖る度合い', 0, 100, cfg.sharp, set('sharp'));
      this.slider(pop, '筆圧感度', '筆圧による太さの変化の大きさ', 0, 100, cfg.sens, set('sens'));
      this.slider(pop, 'ペン先の丸み', '低いほど平たいペン先になり、線の向きで太さが変わる', 0, 100, cfg.round, set('round'));
      const row = h(pop, 'label', 'tg-check');
      const box = h(row, 'input');
      box.type = 'checkbox';
      box.checked = !!cfg.bleed;
      box.addEventListener('change', () => set('bleed')(box.checked));
      const words = h(row, 'span');
      h(words, 'div', '', 'インクの滲み');
      h(words, 'div', 'tg-slider-hint', '線のふちが淡く広がり、ゆっくり書いたところにインクが溜まる');
      if (tool === 'marker') {
        const arow = h(pop, 'label', 'tg-check');
        const abox = h(arow, 'input');
        abox.type = 'checkbox';
        abox.checked = !!cfg.autoShape;
        abox.addEventListener('change', () => {
          cfg.autoShape = abox.checked;
          if (cfg.autoShape) this.autoShapeFor(this.settings.tool);
          this.plugin.saveSoon();
          this.refreshToolbar();
        });
        const awords = h(arow, 'span');
        h(awords, 'div', '', '自動で図形補正をオンにする');
        h(awords, 'div', 'tg-slider-hint', '蛍光ペンを選ぶと図形補正がオンになり、ほかのペンを選ぶとオフになる');
      }
      this.drawPreview(preview, tool);
    });
  }

  strokeFor(tool) {
    const cfg = this.settings.tools[tool];
    const st = { t: tool, c: cfg.color, w: cfg.width, s: false, k: false, pts: [] };
    const f = { sharp: cfg.sharp, sens: cfg.sens, round: cfg.round, bleed: !!cfg.bleed };
    if (!isPlain(f)) st.f = f;
    return st;
  }

  /** A sample stroke at the size it will have on the page. */
  drawPreview(canvas, tool) {
    const width = 264;
    const height = 72;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const unit = this.unitPx() || 1;
    const st = this.strokeFor(tool);
    // Points bunch up towards the right end, as they do where a pen slows down.
    for (let i = 0; i <= 56; i++) {
      const t = 1 - Math.pow(1 - i / 56, 1.8);
      st.pts.push((18 + t * (width - 36)) / unit, (height / 2 - 16 * Math.sin(t * TAU)) / unit, 0.15 + 0.75 * Math.sin(t * Math.PI));
    }
    ctx.setTransform(unit * dpr, 0, 0, unit * dpr, 0, 0);
    drawStroke(ctx, st, true);
  }

  openColorPopover(anchor) {
    let editing = false;
    this.openPopover('color', anchor, (pop) => {
      const s = this.settings;
      const current = s.tools[this.colorTool()].color;
      const swatch = (parent, color, custom) => {
        const el = h(parent, 'div', 'tg-swatch');
        el.style.backgroundColor = color;
        el.setAttribute('aria-label', color);
        el.classList.toggle('is-active', color === current);
        if (custom && editing) {
          el.classList.add('is-removable');
          h(el, 'span', 'tg-swatch-x', '×');
        }
        el.addEventListener('click', () => {
          if (custom && editing) {
            s.customColors = s.customColors.filter((c) => c !== color);
            this.plugin.saveSoon();
            this.fillPopover();
            return;
          }
          this.setColor(color);
          this.closePopover();
        });
      };

      h(pop, 'div', 'tg-pop-title', '基本色');
      const basic = h(pop, 'div', 'tg-swatches');
      BASIC_COLORS.forEach((c) => swatch(basic, c, false));

      const head = h(pop, 'div', 'tg-pop-title tg-pop-head');
      h(head, 'span', '', 'カスタム');
      if (s.customColors.length) {
        const edit = h(head, 'button', 'tg-link', editing ? '完了' : '削除');
        edit.addEventListener('click', () => {
          editing = !editing;
          this.fillPopover();
        });
      }
      const custom = h(pop, 'div', 'tg-swatches');
      s.customColors.forEach((c) => swatch(custom, c, true));
      if (!s.customColors.length) h(custom, 'div', 'tg-slider-hint', 'まだありません');

      const add = h(pop, 'div', 'tg-add-color');
      const picker = h(add, 'input');
      picker.type = 'color';
      picker.value = /^#[0-9a-f]{6}$/i.test(current) ? current : '#1a1a1a';
      picker.setAttribute('aria-label', '追加する色');
      h(add, 'button', '', 'この色を追加').addEventListener('click', () => {
        const color = picker.value.toLowerCase();
        if (!BASIC_COLORS.includes(color) && !s.customColors.includes(color)) s.customColors.push(color);
        this.setColor(color);
        this.fillPopover();
      });
    });
  }

  setColor(color) {
    const s = this.settings;
    s.tools[this.colorTool()].color = color;
    if (s.tool === 'eraser' || s.tool === 'crop') {
      if (s.tool === 'crop') this.clearRegion();
      s.tool = s.lastPen;
      this.autoShapeFor(s.tool);
    }
    if (this.textEdit && s.tool === 'text') {
      this.textEdit.data.c = color;
      this.placeEditor();
    }
    this.plugin.saveSoon();
    this.refreshToolbar();
  }

  // ---- zoom ---------------------------------------------------------------

  zoomBy(factor) {
    const r = this.scroller.getBoundingClientRect();
    this.setZoom(this.zoom * factor, r.left + r.width / 2, r.top + r.height / 2);
  }

  /** Zooms while keeping the page position under (fx, fy) in place. */
  setZoom(zoom, fx, fy) {
    zoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    if (Math.abs(zoom - 1) < 0.03) zoom = 1;
    if (zoom === this.zoom) return;
    let anchor = this.pages[this.horizontal ? this.pageInView() : this.current];
    for (const pg of this.pages) {
      const r = pg.el.getBoundingClientRect();
      if (fx >= r.left && fx <= r.right && fy >= r.top && fy <= r.bottom) anchor = pg;
    }
    // Turning pages, a zoomed view stays on one page, so that the neighbours never show up.
    if (this.horizontal && this.lockPage != null && this.pages[this.lockPage]) anchor = this.pages[this.lockPage];
    let u = 0;
    let v = 0;
    if (anchor) {
      const r = anchor.el.getBoundingClientRect();
      u = (fx - r.left) / r.width;
      v = (fy - r.top) / r.height;
    }
    this.zoom = zoom;
    this.layout();
    if (anchor) {
      const r = anchor.el.getBoundingClientRect();
      this.scroller.scrollLeft += r.left + u * r.width - fx;
      this.scroller.scrollTop += r.top + v * r.height - fy;
    }
    if (this.horizontal && anchor) {
      const index = this.pages.indexOf(anchor);
      if (zoom > 1) {
        this.lockPage = index;
        this.current = index;
        this.clampPaged();
      } else {
        this.lockPage = null;
        this.scrollToPage(index);
      }
    }
    this.visibleSoon();
    this.renderSoon();
    this.refreshToolbar();
  }

  // ---- pointer input ------------------------------------------------------

  onPointerDown(e) {
    if (this.brokenText != null) return;
    if (e.target instanceof Element && e.target.closest('.tg-textedit')) return; // typing
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // Leave the scrollbars to the browser.
    if (e.target === this.scroller && (e.offsetX > this.scroller.clientWidth || e.offsetY > this.scroller.clientHeight)) return;
    e.preventDefault();
    // A pen (or mouse) that comes down while the pages are still sliding finishes the slide first,
    // so the stroke goes on the page that is being turned to, not on the one passing by.
    if (e.pointerType === 'touch' && !this.settings.fingerDraw) this.stopInertia();
    else this.settlePage();
    if (this.textEdit) {
      // A tap outside the text box finishes it.
      this.commitText();
      return;
    }

    if (e.pointerType === 'touch') {
      if (this.penDown) {
        this.ignored.add(e.pointerId);
        return;
      }
      this.capture(e.pointerId);
      if (!this.touches.size) this.panStart = this.scroller.scrollLeft;
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, time: performance.now() });
      if (this.touches.size === 1 && this.settings.fingerDraw && !this.active && this.beginStroke(e)) return;
      if (this.active && this.active.pointerType === 'touch') {
        // A second finger: the first one was the start of a pan or pinch, not a stroke.
        if (performance.now() - this.active.startTime < 350) this.cancelStroke();
        else this.finishStroke();
      }
      this.beginGesture();
      return;
    }

    if (this.active) return;
    if (e.pointerType === 'pen') {
      this.penDown = true;
      // Whatever touches the screen while the pen writes is the hand, not a gesture.
      for (const id of this.touches.keys()) this.ignored.add(id);
      this.touches.clear();
      this.gesture = null;
    }
    this.capture(e.pointerId);
    this.beginStroke(e);
  }

  onPointerMove(e) {
    const a = this.active;
    if (a && e.pointerId === a.pointerId) {
      e.preventDefault();
      const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
      for (const ev of events.length ? events : [e]) this.extendStroke(ev);
      return;
    }
    const touch = this.touches.get(e.pointerId);
    if (touch) {
      touch.x = e.clientX;
      touch.y = e.clientY;
      this.moveGesture();
    }
  }

  onPointerUp(e) {
    if (e.pointerType === 'pen') this.penDown = false;
    this.ignored.delete(e.pointerId);
    const a = this.active;
    if (a && e.pointerId === a.pointerId) {
      this.touches.delete(e.pointerId);
      this.finishStroke();
      return;
    }
    const touch = this.touches.get(e.pointerId);
    if (!touch) return;
    this.touches.delete(e.pointerId);
    if (this.touches.size) {
      this.beginGesture();
      return;
    }
    const g = this.gesture;
    this.gesture = null;
    const still = Math.hypot(touch.x - touch.x0, touch.y - touch.y0) < 8 && performance.now() - touch.time < 400;
    if (still && e.type === 'pointerup' && this.settings.tool === 'text') {
      // While fingers only scroll, a finger tap still places or opens text.
      const el = this.contentEl.ownerDocument.elementFromPoint(touch.x, touch.y);
      const index = el ? this.pages.findIndex((pg) => pg.el === el.closest('.tg-page')) : -1;
      if (index >= 0) {
        const rect = this.pages[index].el.getBoundingClientRect();
        const unit = PAGE_W / rect.width;
        this.openTextAt(index, (touch.x - rect.left) * unit, (touch.y - rect.top) * unit);
      }
      return;
    }
    const flick = g && performance.now() - g.time < 80;
    if (this.snapPage(flick ? g.vx : 0, this.panStart)) return;
    if (flick && g.count === 1) this.startInertia(g.vx, g.vy);
  }

  capture(pointerId) {
    try {
      this.scroller.setPointerCapture(pointerId);
    } catch (err) {
      // not capturable; moves still arrive while the pointer stays over the pages
    }
  }

  pageAt(e) {
    const el = e.target instanceof Element ? e.target.closest('.tg-page') : null;
    return el ? this.pages.findIndex((pg) => pg.el === el) : -1;
  }

  beginStroke(e) {
    let index = this.pageAt(e);
    // Turning pages, the page on screen is the one written on, even where a neighbor peeks in.
    if (this.horizontal && this.zoom <= 1 && this.pages.length) {
      const shown = this.pageInView();
      if (index >= 0 && index !== shown) index = shown;
    }
    if (index < 0) return false;
    const rect = this.pages[index].el.getBoundingClientRect();
    const unit = PAGE_W / rect.width;
    const x = (e.clientX - rect.left) * unit;
    const y = (e.clientY - rect.top) * unit;
    const penEraser = e.pointerType === 'pen' && ((e.buttons & 32) !== 0 || e.button === 5);
    const tool = penEraser ? 'eraser' : this.settings.tool;
    this.active = {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      page: index,
      rect,
      tool,
      stroke: PENS.includes(tool) ? this.strokeFor(tool) : null,
      before: tool === 'eraser' ? this.doc.pages[index].strokes.slice() : null, // for undo
      erased: false,
      erasing: false,
      hit: tool === 'text' ? this.textAt(index, x, y) : null, // text under the pointer
      lasso: tool === 'lasso' ? this.beginLasso(index, x, y) : null,
      crop: tool === 'crop' ? this.beginCrop() : null,
      moving: false,
      dx: 0,
      dy: 0,
      x0: x,
      y0: y,
      startTime: performance.now(),
      lastTime: performance.now(),
      pressure: 0.5,
      x,
      y,
      anchorX: e.clientX,
      anchorY: e.clientY,
      holdTimer: 0,
      snap: null, // the corrected shape while it follows the pen
    };
    this.extendStroke(e);
    this.armHold();
    return true;
  }

  extendStroke(e) {
    const a = this.active;
    // The page may have moved under the pen (a scroll the browser did on its own): follow it.
    const pg = this.pages[a.page];
    if (pg) a.rect = pg.el.getBoundingClientRect();
    const unit = PAGE_W / a.rect.width;
    const x = (e.clientX - a.rect.left) * unit;
    const y = (e.clientY - a.rect.top) * unit;
    if (a.tool === 'eraser') {
      // Sweep from the previous position so that a fast drag does not jump over strokes.
      const r = this.eraserRadius();
      const fromX = a.erasing ? a.x : x;
      const fromY = a.erasing ? a.y : y;
      const steps = Math.max(1, Math.ceil(Math.hypot(x - fromX, y - fromY) / r));
      for (let k = 1; k <= steps; k++) this.eraseAt(fromX + ((x - fromX) * k) / steps, fromY + ((y - fromY) * k) / steps, r);
      a.erasing = true;
      a.x = x;
      a.y = y;
      this.liveSoon();
      return;
    }
    if (a.tool === 'crop') {
      a.x = clamp(x, 0, PAGE_W);
      a.y = clamp(y, 0, PAGE_H);
      this.liveSoon();
      return;
    }
    if (a.tool === 'lasso') {
      const l = a.lasso;
      if (l.mode === 'draw') {
        const last = l.path[l.path.length - 1];
        const d = Math.hypot(x - last[0], y - last[1]);
        if (d >= 2) {
          l.len += d;
          l.path.push([x, y]);
        }
      } else if (l.mode === 'move') {
        l.dx = x - a.x0;
        l.dy = y - a.y0;
      } else {
        const from = Math.hypot(a.x0 - l.box.x0, a.y0 - l.box.y0);
        const now = Math.hypot(x - l.box.x0, y - l.box.y0);
        l.s = from > 8 ? clamp(now / from, 0.1, 8) : 1;
      }
      this.liveSoon();
      return;
    }
    if (a.tool === 'text') {
      if (a.hit && !a.moving && Math.hypot(e.clientX - a.anchorX, e.clientY - a.anchorY) > 6) {
        a.moving = true;
        this.hiddenText = a.hit;
        this.renderPage(a.page);
      }
      if (a.moving) {
        a.dx = x - a.x0;
        a.dy = y - a.y0;
        this.liveSoon();
      }
      return;
    }
    if (a.frozen) return;
    if (a.snap) {
      a.stroke.pts = resizeShape(a.snap, x, y);
      this.liveSoon();
      return;
    }
    const pts = a.stroke.pts;
    const now = performance.now();
    a.rawX = x;
    a.rawY = y;
    let px = x;
    let py = y;
    if (pts.length) {
      // The line trails the pen a little, which takes the hand's tremor out of it.
      px = a.x + (x - a.x) * STABILIZE;
      py = a.y + (y - a.y) * STABILIZE;
      const dist = Math.hypot(px - a.x, py - a.y);
      if (dist < 0.5) return;
      if (e.pointerType !== 'pen') {
        // No pressure sensor: fast strokes are light, slow strokes are heavy.
        const speed = dist / Math.max(1, now - a.lastTime);
        a.pressure += (clamp(0.75 - 0.18 * speed, 0.25, 0.75) - a.pressure) * 0.3;
      }
    }
    if (e.pointerType === 'pen' && e.pressure > 0) a.pressure += (e.pressure - a.pressure) * (pts.length ? 0.5 : 1);
    pts.push(px, py, a.pressure);
    a.x = px;
    a.y = py;
    a.lastTime = now;
    if (Math.hypot(e.clientX - a.anchorX, e.clientY - a.anchorY) > 4) {
      a.anchorX = e.clientX;
      a.anchorY = e.clientY;
      this.armHold();
    }
    this.liveSoon();
  }

  /** Holding the pen still at the end of a stroke corrects it into a shape. */
  armHold() {
    const a = this.active;
    clearTimeout(a.holdTimer);
    if (!this.settings.shapeAssist || !this.settings.holdToSnap || !a.stroke || a.snap || a.frozen) return;
    a.holdTimer = setTimeout(() => {
      if (this.active !== a || a.snap) return;
      const arrow = recognizeArrow(a.stroke.pts);
      if (arrow) {
        // An arrow is fixed as it is; the pen no longer changes it.
        a.stroke.pts = arrow.shaft;
        a.stroke.s = true;
        a.extra = cloneStroke(a.stroke, arrow.head);
        a.frozen = true;
        this.liveSoon();
        return;
      }
      const shape = recognizeShape(a.stroke.pts);
      if (!shape) {
        if (this.settings.shapeDebug) new Notice(`補正なし（長押し）: ${shapeInfo.text}${shapeInfo.arrow ? ` / 矢印: ${shapeInfo.arrow}` : ''}`);
        return;
      }
      a.stroke.pts = shape;
      a.stroke.s = true;
      // From here on, moving the pen without lifting it resizes the shape.
      a.snap = startResize(shape, a.rawX, a.rawY);
      this.liveSoon();
    }, this.settings.holdMs);
  }

  finishStroke() {
    const a = this.active;
    if (!a) return;
    this.endActive();
    const page = this.doc.pages[a.page];
    if (!page) return;
    if (a.tool === 'eraser') {
      if (a.erased) {
        this.pushUndo({ type: 'strokes', page, before: a.before, after: page.strokes.slice() });
        this.changed();
      }
      return;
    }
    if (a.tool === 'lasso') {
      this.finishLasso(a, page);
      return;
    }
    if (a.tool === 'crop') {
      this.finishCrop(a);
      return;
    }
    if (a.tool === 'text') {
      if (!a.moving) {
        this.openTextAt(a.page, a.x0, a.y0);
        return;
      }
      const before = page.texts;
      const moved = Object.assign({}, a.hit, { x: a.hit.x + a.dx, y: a.hit.y + a.dy });
      page.texts = before.map((tx) => (tx === a.hit ? moved : tx));
      this.hiddenText = null;
      this.pushUndo({ type: 'texts', page, before, after: page.texts });
      this.markDirty(a.page);
      this.changed();
      return;
    }
    const st = a.stroke;
    if (!st.pts.length) return;
    // The stabilized line ends where the pen actually lifted.
    if (!a.snap && !a.frozen && Math.hypot(a.rawX - a.x, a.rawY - a.y) >= 0.5) st.pts.push(a.rawX, a.rawY, a.pressure);
    let extra = a.extra || null;
    if (this.settings.shapeAssist && !a.snap && !a.frozen) {
      const arrow = recognizeArrow(st.pts);
      if (arrow) {
        st.pts = arrow.shaft;
        st.s = true;
        extra = cloneStroke(st, arrow.head);
      } else {
        // A "V" next to the end of the line drawn just before it becomes that line's arrowhead.
        const prev = page.strokes[page.strokes.length - 1];
        const head = prev && prev.s ? attachChevron(prev.pts, st.pts) : null;
        const shape = head || recognizeShape(st.pts);
        if (shape) {
          st.pts = shape;
          st.s = true;
        } else if (this.settings.shapeDebug) {
          new Notice(`補正なし: ${shapeInfo.text}${shapeInfo.arrow ? ` / 矢印: ${shapeInfo.arrow}` : ''}`);
        }
      }
    } else if (a.snap && !extra) {
      const prev = page.strokes[page.strokes.length - 1];
      const head = prev && prev.s ? attachChevron(prev.pts, st.pts) : null;
      if (head) st.pts = head;
    }
    if (extra) {
      const before = page.strokes.slice();
      page.strokes.push(st, extra);
      this.pushUndo({ type: 'strokes', page, before, after: page.strokes.slice() });
      this.markDirty(a.page);
      this.changed();
      return;
    }
    page.strokes.push(st);
    this.pushUndo({ type: 'add', page, stroke: st });
    const pg = this.pages[a.page];
    if (pg.canvas.width && !pg.dirty && !page.texts.length) {
      const ctx = pg.canvas.getContext('2d');
      const k = pg.canvas.width / PAGE_W;
      ctx.setTransform(k, 0, 0, k, 0, 0);
      drawStroke(ctx, st, false);
    } else {
      // Typed text stays on top of the ink, so the part of the page under the line is drawn again in order.
      this.markDirty(a.page, strokeArea(st));
    }
    this.changed();
  }

  cancelStroke() {
    const a = this.active;
    if (!a) return;
    this.endActive();
    const page = this.doc.pages[a.page];
    // What an eraser drag that is cut short has removed stays removed, and stays undoable.
    if (a.erased && page) this.pushUndo({ type: 'strokes', page, before: a.before, after: page.strokes.slice() });
    if (this.hiddenText || this.hide) {
      this.hiddenText = null;
      this.hide = null;
      this.markDirty(a.page);
    }
  }

  endActive() {
    const a = this.active;
    clearTimeout(a.holdTimer);
    this.active = null;
    try {
      this.scroller.releasePointerCapture(a.pointerId);
    } catch (err) {
      // the pointer is already gone
    }
    this.drawLive();
  }

  eraserRadius() {
    const cfg = this.settings.tools.eraser;
    return cfg[cfg.mode] / 2;
  }

  eraseAt(x, y, r) {
    const a = this.active;
    const page = this.doc.pages[a.page];
    const whole = this.settings.tools.eraser.mode === 'stroke';
    let area = null;
    for (let i = page.strokes.length - 1; i >= 0; i--) {
      const st = page.strokes[i];
      if (whole) {
        if (!hitStroke(st, x, y, r)) continue;
        page.strokes.splice(i, 1);
      } else {
        const pieces = cutStroke(st, x, y, r);
        if (!pieces) continue;
        page.strokes.splice(i, 1, ...pieces);
      }
      // Only where the erased ink was is drawn again.
      area = unionBox(area, strokeArea(st));
    }
    if (area) {
      a.erased = true;
      this.markDirty(a.page, area);
    }
  }

  liveSoon() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.drawLive();
    });
  }

  /** The stroke in progress is drawn on an overlay and moves to its page when the pen lifts. */
  drawLive() {
    const canvas = this.overlay;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!canvas.width) return;
    const a = this.active;
    const sel = this.sel && (!a || this.sel.page === a.page) ? this.sel : null;
    const region = this.region && !(a && a.tool === 'crop') && (!a || this.region.page === a.page) ? this.region : null;
    const index = a ? a.page : sel ? sel.page : region ? region.page : -1;
    const pg = index >= 0 ? this.pages[index] : null;
    if (!pg) return;
    const rect = a ? a.rect : pg.el.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const box = canvas.getBoundingClientRect();
    const left = (rect.left - box.left) * dpr;
    const top = (rect.top - box.top) * dpr;
    const k = (rect.width / PAGE_W) * dpr;
    const cpx = PAGE_W / rect.width; // page units in one screen pixel
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, rect.width * dpr, rect.height * dpr);
    ctx.clip();
    ctx.setTransform(k, 0, 0, k, left, top);
    if (a && a.tool === 'eraser') {
      ctx.beginPath();
      ctx.arc(a.x, a.y, this.eraserRadius(), 0, TAU);
      ctx.fillStyle = 'rgba(120, 130, 150, 0.18)';
      ctx.fill();
      ctx.lineWidth = dpr / k;
      ctx.strokeStyle = 'rgba(80, 90, 110, 0.7)';
      ctx.stroke();
    } else if (a && a.tool === 'text') {
      if (a.moving) {
        const size = textBox(a.hit);
        drawText(ctx, a.hit, a.dx, a.dy);
        ctx.lineWidth = dpr / k;
        ctx.setLineDash([(4 * dpr) / k, (3 * dpr) / k]);
        ctx.strokeStyle = 'rgba(80, 90, 110, 0.8)';
        ctx.strokeRect(a.hit.x + a.dx, a.hit.y + a.dy, size.w, size.h);
      }
    } else if (a && a.tool === 'crop') {
      this.drawRegion(ctx, cpx, Math.min(a.x0, a.x), Math.min(a.y0, a.y), Math.max(a.x0, a.x), Math.max(a.y0, a.y));
    } else if (a && a.tool === 'lasso') {
      const l = a.lasso;
      if (l.mode === 'draw' && l.path.length > 1) {
        ctx.beginPath();
        ctx.moveTo(l.path[0][0], l.path[0][1]);
        for (let i = 1; i < l.path.length; i++) ctx.lineTo(l.path[i][0], l.path[i][1]);
        ctx.closePath();
        ctx.fillStyle = 'rgba(37, 99, 235, 0.08)';
        ctx.fill();
        ctx.lineWidth = 1.5 * cpx;
        ctx.setLineDash([6 * cpx, 4 * cpx]);
        ctx.strokeStyle = 'rgba(37, 99, 235, 0.9)';
        ctx.stroke();
        ctx.setLineDash([]);
      }
    } else if (a && a.stroke && a.stroke.pts.length) {
      drawStroke(ctx, a.stroke, true);
      if (a.extra) drawStroke(ctx, a.extra, true);
    }
    if (region && region.page === index) this.drawRegion(ctx, cpx, region.x0, region.y0, region.x1, region.y1);
    if (sel) {
      const l = a && a.lasso && a.lasso.mode !== 'draw' ? a.lasso : null;
      const bx = l ? l.box : selectionBox(sel);
      if (bx) {
        let t = { s: 1, dx: 0, dy: 0, ox: 0, oy: 0 };
        if (l && l.mode === 'move') t = { s: 1, dx: l.dx, dy: l.dy, ox: 0, oy: 0 };
        else if (l) t = { s: l.s, dx: 0, dy: 0, ox: bx.x0, oy: bx.y0 };
        if (l) {
          // The selection is drawn where it is being taken to.
          ctx.save();
          ctx.translate(t.ox + t.dx, t.oy + t.dy);
          ctx.scale(t.s, t.s);
          ctx.translate(-t.ox, -t.oy);
          drawImages(ctx, { images: sel.images }, null);
          for (const st of sel.strokes) drawStroke(ctx, st, false);
          for (const tx of sel.texts) drawText(ctx, tx, 0, 0);
          ctx.restore();
        }
        const x0 = t.ox + (bx.x0 - t.ox) * t.s + t.dx;
        const y0 = t.oy + (bx.y0 - t.oy) * t.s + t.dy;
        const x1 = t.ox + (bx.x1 - t.ox) * t.s + t.dx;
        const y1 = t.oy + (bx.y1 - t.oy) * t.s + t.dy;
        ctx.lineWidth = 1.5 * cpx;
        ctx.setLineDash([6 * cpx, 4 * cpx]);
        ctx.strokeStyle = 'rgba(37, 99, 235, 0.95)';
        ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(x1, y1, 9 * cpx, 0, TAU);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.lineWidth = 2 * cpx;
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // ---- range selection (crop tool) ----------------------------------------
  // Like PDF++'s rectangle selection: a box dragged anywhere on the page, written on or not.

  beginCrop() {
    this.clearRegion();
    return {};
  }

  finishCrop(a) {
    const x0 = Math.min(a.x0, a.x);
    const y0 = Math.min(a.y0, a.y);
    const x1 = Math.max(a.x0, a.x);
    const y1 = Math.max(a.y0, a.y);
    if (x1 - x0 < 12 || y1 - y0 < 12) {
      // A tap: nothing is selected.
      this.clearRegion();
      return;
    }
    this.region = { page: a.page, x0: Math.floor(x0), y0: Math.floor(y0), x1: Math.ceil(x1), y1: Math.ceil(y1) };
    this.refreshSelBar();
    this.drawLive();
    // As in PDF++, the embed is copied as soon as the box is drawn.
    this.copySelEmbed(true);
  }

  clearRegion() {
    if (!this.region) return;
    this.region = null;
    this.refreshSelBar();
    this.drawLive();
  }

  /** The selected range, dimmed outside, with a dashed edge. */
  drawRegion(ctx, cpx, x0, y0, x1, y1) {
    ctx.save();
    ctx.fillStyle = 'rgba(15, 23, 42, 0.12)';
    ctx.beginPath();
    ctx.rect(0, 0, PAGE_W, PAGE_H);
    ctx.rect(x0, y0, x1 - x0, y1 - y0);
    ctx.fill('evenodd');
    ctx.fillStyle = 'rgba(37, 99, 235, 0.06)';
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    ctx.lineWidth = 1.5 * cpx;
    ctx.setLineDash([6 * cpx, 4 * cpx]);
    ctx.strokeStyle = 'rgba(37, 99, 235, 0.95)';
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    ctx.restore();
  }

  // ---- lasso selection ------------------------------------------------------

  beginLasso(index, x, y) {
    const sel = this.sel && this.sel.page === index ? this.sel : null;
    const unit = PAGE_W / this.pages[index].el.getBoundingClientRect().width;
    let mode = 'draw';
    let box = null;
    if (sel) {
      box = selectionBox(sel);
      if (box && Math.hypot(x - box.x1, y - box.y1) < 26 * unit) mode = 'scale';
      else if (box && x >= box.x0 - 8 * unit && x <= box.x1 + 8 * unit && y >= box.y0 - 8 * unit && y <= box.y1 + 8 * unit) mode = 'move';
    }
    if (mode !== 'draw') {
      // The page is drawn without the selection while it is on the move.
      this.hide = new Set([...sel.strokes, ...sel.texts, ...sel.images]);
      this.renderPage(index);
    }
    return { mode, box, path: [[x, y]], dx: 0, dy: 0, s: 1, len: 0 };
  }

  finishLasso(a, page) {
    const l = a.lasso;
    this.hide = null;
    if (l.mode === 'draw') {
      const picked = l.len < 14 ? this.pickAt(a.page, a.x0, a.y0) : this.pickInside(a.page, l.path);
      this.setSel(picked.strokes.length || picked.texts.length || picked.images.length ? picked : null);
      return;
    }
    const moved = l.mode === 'move' ? Math.hypot(l.dx, l.dy) > 2 : Math.abs(l.s - 1) > 0.01;
    if (!moved) {
      this.markDirty(a.page);
      this.drawLive();
      return;
    }
    this.applyTransform(page, a.page, l.mode === 'move'
      ? { s: 1, dx: l.dx, dy: l.dy, ox: 0, oy: 0 }
      : { s: l.s, dx: 0, dy: 0, ox: l.box.x0, oy: l.box.y0 });
  }

  pickInside(index, poly) {
    const page = this.doc.pages[index];
    const out = { page: index, strokes: [], texts: [], images: [] };
    const f = this.settings.tools.lasso;
    // Anything the lasso touches is selected whole, of the kinds the lasso is set to pick up.
    for (const st of f.ink ? page.strokes : []) {
      if (st.pts.length && polyTouchesStroke(poly, st.pts)) out.strokes.push(st);
    }
    for (const tx of f.text ? page.texts : []) {
      const size = textBox(tx);
      if (polyTouchesRect(poly, tx.x, tx.y, tx.x + size.w, tx.y + size.h)) out.texts.push(tx);
    }
    for (const im of f.image ? page.images : []) {
      if (polyTouchesRect(poly, im.x, im.y, im.x + im.w, im.y + im.h)) out.images.push(im);
    }
    return out;
  }

  /** A tap with the lasso picks the single thing under it. */
  pickAt(index, x, y) {
    const page = this.doc.pages[index];
    const out = { page: index, strokes: [], texts: [], images: [] };
    const f = this.settings.tools.lasso;
    const text = f.text ? this.textAt(index, x, y) : null;
    if (text) {
      out.texts.push(text);
      return out;
    }
    for (let i = f.ink ? page.strokes.length - 1 : -1; i >= 0; i--) {
      if (hitStroke(page.strokes[i], x, y, 10)) {
        out.strokes.push(page.strokes[i]);
        return out;
      }
    }
    for (let i = f.image ? page.images.length - 1 : -1; i >= 0; i--) {
      const im = page.images[i];
      if (x >= im.x && x <= im.x + im.w && y >= im.y && y <= im.y + im.h) {
        out.images.push(im);
        return out;
      }
    }
    return out;
  }

  setSel(sel) {
    this.sel = sel;
    this.refreshSelBar();
    this.drawLive();
  }

  clearSel() {
    if (!this.sel) return;
    this.sel = null;
    this.refreshSelBar();
    this.drawLive();
  }

  pageState(page) {
    return { strokes: page.strokes.slice(), texts: page.texts.slice(), images: page.images.slice() };
  }

  commitSnap(page, index, before, sel) {
    this.pushUndo({ type: 'snap', page, before, after: this.pageState(page) });
    this.sel = sel;
    this.markDirty(index);
    this.changed();
    this.refreshSelBar();
    this.drawLive();
  }

  applyTransform(page, index, t) {
    const sel = this.sel;
    const before = this.pageState(page);
    const swap = new Map();
    const next = { page: sel.page, strokes: [], texts: [], images: [] };
    for (const st of sel.strokes) {
      const n = xformStroke(st, t);
      swap.set(st, n);
      next.strokes.push(n);
    }
    for (const tx of sel.texts) {
      const n = xformText(tx, t);
      swap.set(tx, n);
      next.texts.push(n);
    }
    for (const im of sel.images) {
      const n = xformImage(im, t);
      swap.set(im, n);
      next.images.push(n);
    }
    page.strokes = page.strokes.map((o) => swap.get(o) || o);
    page.texts = page.texts.map((o) => swap.get(o) || o);
    page.images = page.images.map((o) => swap.get(o) || o);
    this.commitSnap(page, index, before, next);
  }

  deleteSel() {
    const sel = this.sel;
    if (!sel) return;
    const page = this.doc.pages[sel.page];
    const before = this.pageState(page);
    page.strokes = page.strokes.filter((o) => !sel.strokes.includes(o));
    page.texts = page.texts.filter((o) => !sel.texts.includes(o));
    page.images = page.images.filter((o) => !sel.images.includes(o));
    this.commitSnap(page, sel.page, before, null);
  }

  duplicateSel() {
    const sel = this.sel;
    if (!sel) return;
    const page = this.doc.pages[sel.page];
    const before = this.pageState(page);
    const t = { s: 1, ox: 0, oy: 0, dx: 30, dy: 30 };
    const next = { page: sel.page, strokes: sel.strokes.map((o) => xformStroke(o, t)), texts: sel.texts.map((o) => xformText(o, t)), images: sel.images.map((o) => xformImage(o, t)) };
    page.strokes.push(...next.strokes);
    page.texts.push(...next.texts);
    page.images.push(...next.images);
    this.commitSnap(page, sel.page, before, next);
  }

  buildSelBar() {
    const bar = h(this.bodyEl, 'div', 'tg-selbar');
    bar.hidden = true;
    this.selBar = bar;
    const add = (icons, label, fn) => {
      const el = h(bar, 'div', 'clickable-icon tg-btn');
      el.setAttribute('aria-label', label);
      safeIcon(el, icons);
      el.addEventListener('click', fn);
      return el;
    };
    this.selBtns = [
      add(['scissors'], '切り取り（別のページに貼り付けられます）', () => this.cutSel()),
      add(['clipboard-copy', 'copy'], 'コピー', () => this.copySel(true)),
      add(['copy-plus', 'copy'], '複製', () => this.duplicateSel()),
      add(['trash-2', 'trash'], '削除', () => this.deleteSel()),
    ];
    this.regionBtns = [
      add(['link', 'clipboard-copy'], '範囲の埋め込みをもう一度コピー（ノートに貼り付け）', () => this.copySelEmbed()),
      add(['file-output', 'share', 'upload'], '範囲をノートに挿入（ノートを選ぶ）', () => this.insertSelIntoNote()),
      add(['image-down', 'image'], '範囲を画像として保存', () => this.exportRegion()),
      add(['x'], '範囲選択を解除', () => this.clearRegion()),
    ];
    this.pasteBtn = add(['clipboard-paste', 'clipboard'], 'このページに貼り付け', () => this.paste());
    this.selBtns.push(add(['x'], '選択を解除', () => this.clearSel()));
  }

  refreshSelBar() {
    if (!this.selBar) return;
    const clip = this.plugin.clip;
    const pasting = !!clip && this.settings.tool === 'lasso';
    const region = !!this.region && this.settings.tool === 'crop';
    this.selBar.hidden = !this.sel && !pasting && !region;
    for (const b of this.selBtns) b.style.display = this.sel ? '' : 'none';
    for (const b of this.regionBtns) b.style.display = region ? '' : 'none';
    this.pasteBtn.style.display = clip && !region ? '' : 'none';
  }

  /** Keeps a copy of the selection (in this session, shared by every handwriting note). */
  copySel(tell) {
    const sel = this.sel;
    if (!sel) return false;
    const same = { s: 1, ox: 0, oy: 0, dx: 0, dy: 0 };
    this.plugin.clip = {
      strokes: sel.strokes.map((o) => xformStroke(o, same)),
      texts: sel.texts.map((o) => xformText(o, same)),
      images: sel.images.map((o) => xformImage(o, same)),
    };
    if (tell) new Notice('コピーしました。貼り付けるページを開いて、投げ縄ツールの「貼り付け」を押してください。');
    this.refreshSelBar();
    return true;
  }

  cutSel() {
    if (!this.copySel(false)) return;
    this.deleteSel();
    new Notice('切り取りました。貼り付けるページを開いて、投げ縄ツールの「貼り付け」を押してください。');
    this.refreshSelBar();
  }

  /** Puts what was cut or copied on the page in view, where it was on its own page, and selects it. */
  paste() {
    const clip = this.plugin.clip;
    if (!clip || this.brokenText != null) return;
    this.commitText();
    const index = this.horizontal ? this.pageInView() : this.current;
    const page = this.doc.pages[index];
    if (!page) return;
    const box = selectionBox(clip);
    let dx = 0;
    let dy = 0;
    if (box) {
      // Kept inside the page; the same spot again on the same page is offset a little.
      dx = clamp(0, -box.x0, PAGE_W - box.x1);
      dy = clamp(0, -box.y0, PAGE_H - box.y1);
      const again = page.strokes.some((st) => clip.strokes.some((c) => c.pts.length === st.pts.length && c.pts[0] === st.pts[0] && c.pts[1] === st.pts[1]));
      if (again) {
        dx += 30;
        dy += 30;
      }
    }
    const t = { s: 1, ox: 0, oy: 0, dx, dy };
    const before = this.pageState(page);
    const next = { page: index, strokes: clip.strokes.map((o) => xformStroke(o, t)), texts: clip.texts.map((o) => xformText(o, t)), images: clip.images.map((o) => xformImage(o, t)) };
    page.strokes.push(...next.strokes);
    page.texts.push(...next.texts);
    page.images.push(...next.images);
    if (this.settings.tool !== 'lasso') {
      this.settings.tool = 'lasso';
      this.plugin.saveSoon();
    }
    this.commitSnap(page, index, before, next);
  }

  // ---- images and PDFs ------------------------------------------------------

  openImageMenu(e) {
    this.closePopover();
    const menu = new Menu();
    menu.addItem((item) => item.setTitle('写真・ファイルを選ぶ（この端末）').setIcon('image-plus').onClick(() => this.pickDeviceFile()));
    menu.addItem((item) => item.setTitle('Vault のファイルから選ぶ').setIcon('folder-open').onClick(() => this.pickVaultFile()));
    menu.showAtMouseEvent(e);
  }

  pickDeviceFile() {
    const doc = this.contentEl.ownerDocument;
    const input = doc.createElement('input');
    input.type = 'file';
    input.accept = 'image/*,application/pdf,.pdf';
    input.style.display = 'none';
    doc.body.appendChild(input);
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      input.remove();
      if (file) await this.importFile(file.name, await file.arrayBuffer(), file.type);
    });
    input.addEventListener('cancel', () => input.remove());
    input.click();
  }

  pickVaultFile() {
    const files = this.app.vault.getFiles()
      .filter((f) => IMAGE_EXTS.includes(f.extension.toLowerCase()) || f.extension.toLowerCase() === 'pdf')
      .sort((a, b) => b.stat.mtime - a.stat.mtime);
    if (!files.length) {
      new Notice('Vault に画像や PDF がありません。');
      return;
    }
    new ListPicker(this.app, '挿入する画像・PDF を選択', files.map((f) => ({ label: f.path, value: f })), async (file) => {
      try {
        if (file.extension.toLowerCase() === 'pdf') await this.importPdf(file.name, await this.app.vault.readBinary(file));
        else await this.placeImage(file.path);
      } catch (err) {
        new Notice(`挿入できませんでした: ${errorMessage(err)}`);
      }
    }).open();
  }

  async saveAttachment(name, buf) {
    const path = await this.app.fileManager.getAvailablePathForAttachment(name, this.file.path);
    return this.app.vault.createBinary(path, buf);
  }

  /** Photos are made smaller (and JPEG) before they are saved in the vault. */
  async prepareImage(name, buf, type) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (['png', 'gif', 'svg'].includes(ext)) return { name, data: buf };
    try {
      const bitmap = await createImageBitmap(new Blob([buf], { type: type || MIME[ext] || 'image/jpeg' }));
      const scale = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
      const canvas = this.contentEl.ownerDocument.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
      if (!blob) return { name, data: buf };
      return { name: `${name.replace(/\.[^.]+$/, '')}.jpg`, data: await blob.arrayBuffer() };
    } catch (err) {
      return { name, data: buf };
    }
  }

  async importFile(name, buf, type) {
    try {
      const ext = (name.split('.').pop() || '').toLowerCase();
      if (ext === 'pdf' || type === 'application/pdf') {
        await this.importPdf(name, buf);
        return;
      }
      const prepared = await this.prepareImage(name, buf, type);
      const file = await this.saveAttachment(prepared.name, prepared.data);
      await this.placeImage(file.path);
    } catch (err) {
      new Notice(`挿入できませんでした: ${errorMessage(err)}`);
    }
  }

  /** Puts an image on the current page and selects it, ready to move and resize. */
  async placeImage(path) {
    const entry = imageEntry(path);
    await entry.promise;
    const page = this.doc.pages[this.current];
    if (!page) return;
    let w = entry.state === 'ready' ? entry.img.naturalWidth : 400;
    let hh = entry.state === 'ready' ? entry.img.naturalHeight : 300;
    const fit = Math.min(1, 640 / w, 900 / hh);
    w *= fit;
    hh *= fit;
    const image = { p: path, x: Math.round((PAGE_W - w) / 2), y: 100, w, h: hh };
    const before = this.pageState(page);
    page.images.push(image);
    this.settings.tool = 'lasso';
    this.plugin.saveSoon();
    this.commitSnap(page, this.current, before, { page: this.current, strokes: [], texts: [], images: [image] });
  }

  /** Every page of the PDF becomes a new page of this note with the page as its background image. */
  /** Every page of the PDF becomes a new page of this note with the page as its background image. */
  async importPdf(name, buf) {
    try {
      const { pages, count, total } = await pdfToPages(this.app, buf, name, this.file.path, this.contentEl.ownerDocument);
      const op = { type: 'group', ops: pages.map((page, k) => ({ type: 'pageAdd', index: this.current + 1 + k, page })) };
      this.applyOp(op, false);
      this.pushUndo(op);
      this.changed();
      new Notice(`PDF の ${count} ページを挿入しました${total > count ? `（先頭の ${count} ページのみ）` : ''}。`);
    } catch (err) {
      new Notice(`PDF を読み込めませんでした: ${errorMessage(err)}`);
    }
  }

  // ---- typed text ---------------------------------------------------------

  textAt(index, x, y) {
    const texts = this.doc.pages[index].texts;
    for (let i = texts.length - 1; i >= 0; i--) {
      const tx = texts[i];
      const size = textBox(tx);
      if (x >= tx.x - 6 && x <= tx.x + size.w + 6 && y >= tx.y - 6 && y <= tx.y + size.h + 6) return tx;
    }
    return null;
  }

  /** Opens the text under (x, y) for editing, or starts a new one there. */
  openTextAt(index, x, y) {
    const cfg = this.settings.tools.text;
    const item = this.textAt(index, x, y);
    const data = item
      ? { x: item.x, y: item.y, s: item.s, c: item.c, t: item.t }
      : { x, y: y - (cfg.size * TEXT_LINE) / 2, s: cfg.size, c: cfg.color, t: '' };
    if (item && item.w > 0) data.w = item.w;
    // A new text gets a box about `textChars` full-width characters wide (never past the right margin
    // of the page), so long lines wrap. A full-width character is about one font size wide.
    if (!item) {
      const chars = clamp(Math.round(Number(this.settings.textChars)) || DEFAULT_SETTINGS.textChars, 2, 100);
      data.w = Math.max(cfg.size * 2, Math.min(chars * cfg.size + 1, PAGE_W - TEXT_MARGIN - x));
    }
    this.commitText();
    const el = h(this.pages[index].el, 'textarea', 'tg-textedit');
    el.spellcheck = false;
    el.value = data.t;
    el.addEventListener('input', () => {
      this.placeEditor();
      if (this.brokenText == null) this.requestSave();
    });
    const grip = h(this.pages[index].el, 'div', 'tg-textgrip');
    grip.setAttribute('aria-label', '文字の幅を変える');
    const sizer = h(this.pages[index].el, 'div', 'tg-textsize');
    this.textEdit = { page: this.doc.pages[index], index, item, data, el, grip, sizer };
    this.bindTextGrip(this.textEdit);
    this.buildTextSizer(this.textEdit);
    if (item) {
      // The box replaces the drawn text while it is edited: only around it is the page drawn again.
      const pg = this.pages[index];
      const size = textBox(item);
      const pad = 8 + item.s * 0.5;
      if (pg && pg.canvas.width && !pg.dirty) this.repaintArea(index, [item.x - pad, item.y - pad, item.x + size.w + pad * 2, item.y + size.h + pad]);
      else this.renderPage(index);
    }
    this.placeEditor();
    el.focus();
  }

  /** The small bar above the text box: the font size of this box only. */
  buildTextSizer(ed) {
    const { sizer, el } = ed;
    const keep = (e) => {
      // Neither closes the box nor takes the focus from it.
      e.preventDefault();
      e.stopPropagation();
    };
    for (const type of ['pointerdown', 'mousedown', 'touchstart']) sizer.addEventListener(type, keep, { passive: false });
    const label = h(sizer, 'span', 'tg-textsize-value');
    const button = (text, aria, step) => {
      const b = h(sizer, 'button', 'tg-textsize-btn', text);
      b.setAttribute('aria-label', aria);
      // On pointerup: the touchstart is held back (to keep the keyboard up), so no click comes on iPad.
      b.addEventListener('pointerup', (e) => {
        keep(e);
        this.setEditSize(ed, step(ed.data.s));
      });
      b.addEventListener('click', keep);
      return b;
    };
    sizer.insertBefore(button('A−', '文字を小さく', (v) => TEXT_SIZES.slice().reverse().find((x) => x < v) || TEXT_SIZES[0]), label);
    button('A+', '文字を大きく', (v) => TEXT_SIZES.find((x) => x > v) || TEXT_SIZES[TEXT_SIZES.length - 1]);
    ed.sizeLabel = label;
    label.setAttribute('aria-label', 'このテキストボックスの文字の大きさ');
    label.textContent = String(Math.round(ed.data.s));
    el.addEventListener('keydown', (e) => {
      // Ctrl/Cmd + Shift + > / < : larger / smaller, as in word processors.
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey) return;
      if (e.key === '>' || e.key === '.') {
        e.preventDefault();
        this.setEditSize(ed, TEXT_SIZES.find((x) => x > ed.data.s) || TEXT_SIZES[TEXT_SIZES.length - 1]);
      } else if (e.key === '<' || e.key === ',') {
        e.preventDefault();
        this.setEditSize(ed, TEXT_SIZES.slice().reverse().find((x) => x < ed.data.s) || TEXT_SIZES[0]);
      }
    });
  }

  /** Changes the font size of the text box being edited; its width grows with it, so lines keep their length. */
  setEditSize(ed, size) {
    const data = ed.data;
    const v = clamp(Math.round(size), TEXT_SIZES[0], TEXT_SIZES[TEXT_SIZES.length - 1]);
    if (v === data.s) return;
    if (data.w > 0) data.w = clamp(data.w * (v / data.s), v * 2, Math.max(v * 2, PAGE_W - data.x));
    data.s = v;
    if (ed.sizeLabel) ed.sizeLabel.textContent = String(v);
    this.placeEditor();
    if (this.textEdit === ed) ed.el.focus();
    if (this.brokenText == null) this.requestSave();
  }

  /** Dragging the handle on the right edge of the text box changes its width. */
  bindTextGrip(ed) {
    const { grip, data, el } = ed;
    let drag = null;
    const stop = (e) => {
      e.preventDefault();
      e.stopPropagation();
    };
    grip.addEventListener('pointerdown', (e) => {
      stop(e);
      const unit = this.unitPx();
      drag = { id: e.pointerId, x0: e.clientX, w0: data.w > 0 ? data.w : el.offsetWidth / unit };
      try {
        grip.setPointerCapture(e.pointerId);
      } catch (err) {
        // moves still arrive while the pointer stays over the handle
      }
    });
    grip.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      stop(e);
      const w = drag.w0 + (e.clientX - drag.x0) / this.unitPx();
      data.w = clamp(w, data.s * 2, Math.max(data.s * 2, PAGE_W - data.x));
      this.placeEditor();
    });
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      stop(e);
      drag = null;
      if (this.textEdit === ed) {
        el.focus();
        if (this.brokenText == null) this.requestSave();
      }
    };
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
  }

  /** Sizes and positions the text box for the current zoom and content. */
  placeEditor() {
    const ed = this.textEdit;
    if (!ed) return;
    const unit = this.unitPx();
    const { data, el, grip } = ed;
    const boxed = data.w > 0;
    el.wrap = boxed ? 'soft' : 'off';
    el.classList.toggle('tg-boxed', boxed);
    el.style.left = `${data.x * unit}px`;
    el.style.top = `${data.y * unit}px`;
    el.style.fontFamily = TEXT_FONT;
    el.style.fontSize = `${data.s * unit}px`;
    el.style.lineHeight = String(TEXT_LINE);
    el.style.color = data.c;
    el.style.caretColor = data.c;
    // Not wrapped: wide enough for the text both as it is laid out on the page and in this device's font.
    const shown = el.value.split('\n').reduce((m, line) => Math.max(m, measurer(data.s).measureText(line).width), 0);
    const w = boxed ? data.w : Math.max(textWidth(el.value, data.s), shown) + data.s * 1.5;
    el.style.width = `${w * unit}px`;
    // The box grows with its lines; the browser's own wrapping can take a line more than ours.
    const lines = Math.max(1, textLines(el.value, data.s, data.w).length);
    let height = lines * data.s * TEXT_LINE * unit;
    if (boxed) {
      el.style.height = '0px';
      height = Math.max(height, el.scrollHeight);
    }
    el.style.height = `${height}px`;
    grip.style.left = `${(data.x + w) * unit}px`;
    grip.style.top = `${data.y * unit}px`;
    grip.style.height = `${height}px`;
    if (ed.sizer) {
      // Above the box, or below it when there is no room above.
      const below = data.y * unit < 44;
      ed.sizer.style.left = `${data.x * unit}px`;
      ed.sizer.style.top = `${below ? data.y * unit + height + 6 : data.y * unit}px`;
      ed.sizer.style.transform = below ? 'none' : '';
    }
  }

  /** The texts of the edited page as they will be once the box is closed, or null if nothing changed. */
  editedTexts(ed) {
    const text = ed.el.value.replace(/\s+$/, '');
    const before = ed.page.texts;
    if (!ed.item) return text ? before.concat([Object.assign({}, ed.data, { t: text })]) : null;
    if (!text) return before.filter((tx) => tx !== ed.item);
    if (text === ed.item.t && ed.data.c === ed.item.c && ed.data.s === ed.item.s && ed.data.w === ed.item.w) return null;
    return before.map((tx) => (tx === ed.item ? Object.assign({}, ed.data, { t: text }) : tx));
  }

  /** Moves the typed text from its box into the page. */
  commitText() {
    const ed = this.textEdit;
    if (!ed) return;
    this.textEdit = null;
    const page = ed.page;
    const index = this.doc.pages.indexOf(page);
    const before = page.texts;
    const after = this.editedTexts(ed);
    // Only around the text, before and after the edit, is the page drawn again.
    const around = (tx) => {
      const size = textBox(tx);
      const pad = 8 + tx.s * 0.5;
      return [tx.x - pad, tx.y - pad, tx.x + size.w + pad * 2, tx.y + size.h + pad];
    };
    let area = around(Object.assign({}, ed.data, { t: ed.el.value.replace(/\s+$/, '') }));
    if (ed.item) area = unionBox(area, around(ed.item));
    ed.el.remove();
    ed.grip.remove();
    if (ed.sizer) ed.sizer.remove();
    if (after) {
      page.texts = after;
      this.pushUndo({ type: 'texts', page, before, after });
    }
    if (index >= 0 && (after || ed.item)) this.markDirty(index, area);
    if (after) this.changed();
    else this.refreshToolbar();
  }

  // ---- finger gestures ----------------------------------------------------

  beginGesture() {
    const pts = Array.from(this.touches.values());
    if (!pts.length) {
      this.gesture = null;
      return;
    }
    const cx = pts.reduce((sum, p) => sum + p.x, 0) / pts.length;
    const cy = pts.reduce((sum, p) => sum + p.y, 0) / pts.length;
    this.gesture = {
      count: pts.length,
      cx,
      cy,
      dist: pts.length >= 2 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0,
      zoom: this.zoom,
      time: performance.now(),
      vx: 0,
      vy: 0,
    };
  }

  moveGesture() {
    const g = this.gesture;
    const pts = Array.from(this.touches.values());
    if (!g || pts.length !== g.count) {
      this.beginGesture();
      return;
    }
    const cx = pts.reduce((sum, p) => sum + p.x, 0) / pts.length;
    const cy = pts.reduce((sum, p) => sum + p.y, 0) / pts.length;
    const now = performance.now();
    const dt = Math.max(1, now - g.time);
    const dx = cx - g.cx;
    const dy = cy - g.cy;
    this.scroller.scrollLeft -= dx;
    this.scroller.scrollTop -= dy;
    this.clampPaged();
    g.vx += (dx / dt - g.vx) * 0.5;
    g.vy += (dy / dt - g.vy) * 0.5;
    g.cx = cx;
    g.cy = cy;
    g.time = now;
    if (g.count >= 2 && g.dist > 0) {
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      this.setZoom(g.zoom * (dist / g.dist), cx, cy);
    }
  }

  startInertia(vx, vy) {
    if (Math.hypot(vx, vy) < 0.15) return;
    let last = performance.now();
    // Turning pages: gliding across a zoomed page stops at its edge instead of turning it.
    let min = -Infinity;
    let max = Infinity;
    if (this.horizontal) {
      const slot = this.pageWidth + 2 * this.slotPad;
      const i = this.lockPage != null
        ? this.lockPage
        : clamp(Math.floor(this.scroller.scrollLeft / slot), 0, Math.max(0, this.pages.length - 1));
      min = i * slot;
      max = min + slot - this.scroller.clientWidth;
    }
    const step = (now) => {
      const dt = Math.min(40, now - last);
      last = now;
      this.scroller.scrollLeft = clamp(this.scroller.scrollLeft - vx * dt, min, max);
      this.scroller.scrollTop -= vy * dt;
      const decay = Math.pow(0.995, dt);
      vx *= decay;
      vy *= decay;
      if (Math.hypot(vx, vy) > 0.03) {
        this.inertia = requestAnimationFrame(step);
      } else {
        this.inertia = 0;
        this.snapPage(0);
      }
    };
    this.inertia = requestAnimationFrame(step);
  }

  // ---- turning pages (horizontal mode) ------------------------------------

  /**
   * When the view rests between two pages, slides to one of them: the one the finger was flicked
   * or dragged towards, otherwise the nearer one. Returns true when it started sliding.
   */
  snapPage(vx, from) {
    // Zoomed in, pages are never turned by a drag: that only pans over the page.
    if (!this.horizontal || this.zoom > 1 || !this.pages.length || this.touches.size || this.active || this.inertia) return false;
    const sc = this.scroller;
    const viewW = sc.clientWidth;
    const slot = this.pageWidth + 2 * this.slotPad;
    const room = slot - viewW; // how far a zoomed page can be panned sideways
    const left = sc.scrollLeft;
    const i = clamp(Math.floor(left / slot), 0, this.pages.length - 1);
    const end = i * slot + room;
    if (left <= end + 1) return false; // resting on page i
    const next = (i + 1) * slot;
    let forward = left - end > viewW / 2;
    if (from != null && Math.abs(left - from) > viewW * 0.15) forward = left > from;
    if (Math.abs(vx) > 0.3) forward = vx < 0;
    this.slideTo(forward && i + 1 < this.pages.length ? next : end);
    return true;
  }

  /** The page that takes up most of the view (measured now, unlike `current`, which updates a frame later). */
  pageInView() {
    if (this.lockPage != null) return this.lockPage;
    const view = this.scroller.getBoundingClientRect();
    let best = 0;
    let bestOverlap = -1;
    this.pages.forEach((pg, i) => {
      const r = pg.el.getBoundingClientRect();
      const overlap = Math.min(r.right, view.right) - Math.max(r.left, view.left);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        best = i;
      }
    });
    return best;
  }

  /** Keeps a zoomed view inside the page it is on, when turning pages. */
  clampPaged() {
    if (!this.horizontal || this.zoom <= 1 || this.lockPage == null) return;
    const sc = this.scroller;
    const slot = this.pageWidth + 2 * this.slotPad;
    const min = this.lockPage * slot;
    const max = min + Math.max(0, slot - sc.clientWidth);
    const left = clamp(sc.scrollLeft, min, max);
    if (left !== sc.scrollLeft) sc.scrollLeft = left;
  }

  slideTo(target) {
    this.stopInertia();
    const sc = this.scroller;
    const from = sc.scrollLeft;
    const start = performance.now();
    this.slideTarget = target;
    const step = (now) => {
      const t = Math.min(1, (now - start) / 240);
      sc.scrollLeft = from + (target - from) * (1 - Math.pow(1 - t, 3));
      this.inertia = t < 1 ? requestAnimationFrame(step) : 0;
      if (t >= 1) this.slideTarget = null;
    };
    this.inertia = requestAnimationFrame(step);
  }

  /**
   * Turning pages: puts the view exactly on one page at once — the one a slide was going to, or the
   * one that fills most of the view — instead of leaving it between two pages.
   */
  settlePage() {
    const target = this.inertia ? this.slideTarget : null;
    this.stopInertia();
    this.slideTarget = null;
    clearTimeout(this.snapTimer);
    if (!this.horizontal || this.zoom > 1 || !this.pages.length) return;
    const slot = this.pageWidth + 2 * this.slotPad;
    const left = target != null ? target : clamp(this.pageInView(), 0, this.pages.length - 1) * slot;
    if (Math.abs(this.scroller.scrollLeft - left) > 0.5) {
      this.scroller.scrollLeft = left;
      this.updateVisible();
    }
  }

  /** Shows page `index`: slides to it when turning pages, scrolls to it otherwise. */
  goToPage(index) {
    if (index < 0 || index >= this.pages.length) return;
    this.commitText();
    if (this.horizontal && this.zoom > 1) {
      // Zoomed in: show the start of the other page at once.
      this.stopInertia();
      this.lockPage = index;
      this.current = index;
      this.scroller.scrollLeft = index * (this.pageWidth + 2 * this.slotPad);
      this.scroller.scrollTop = 0;
      this.visibleSoon();
      this.refreshToolbar();
    } else if (this.horizontal) {
      this.slideTo(index * (this.pageWidth + 2 * this.slotPad));
    } else {
      this.scrollToPage(index);
    }
  }

  stopInertia() {
    if (this.inertia) cancelAnimationFrame(this.inertia);
    this.inertia = 0;
  }

  // ---- undo ---------------------------------------------------------------

  pushUndo(op) {
    this.undoStack.push(op);
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack = [];
  }

  undo() {
    if (this.active) return;
    this.commitText();
    const op = this.undoStack.pop();
    if (!op) return;
    this.applyOp(op, true);
    this.redoStack.push(op);
    this.changed();
  }

  redo() {
    if (this.active) return;
    this.commitText();
    const op = this.redoStack.pop();
    if (!op) return;
    this.applyOp(op, false);
    this.undoStack.push(op);
    this.changed();
  }

  applyOp(op, reverse) {
    const pages = this.doc.pages;
    if (op.type === 'add') {
      const i = op.page.strokes.indexOf(op.stroke);
      if (!reverse) op.page.strokes.push(op.stroke);
      else if (i >= 0) op.page.strokes.splice(i, 1);
    } else if (op.type === 'strokes') {
      op.page.strokes = (reverse ? op.before : op.after).slice();
    } else if (op.type === 'snap') {
      const src = reverse ? op.before : op.after;
      op.page.strokes = src.strokes.slice();
      op.page.texts = src.texts.slice();
      op.page.images = src.images.slice();
      this.clearSel();
    } else if (op.type === 'group') {
      for (const o of reverse ? op.ops.slice().reverse() : op.ops) this.applyOp(o, reverse);
      return;
    } else if (op.type === 'texts') {
      op.page.texts = reverse ? op.before : op.after;
    } else if (op.type === 'template') {
      op.page.bg = reverse ? op.from : op.to;
    } else if (op.type === 'order') {
      this.applyOrder(reverse ? op.before : op.after);
      return;
    } else if (op.type === 'pageAdd' || op.type === 'pageDelete') {
      this.clearRegion(); // the page numbers change
      const insert = (op.type === 'pageAdd') !== reverse;
      if (insert) pages.splice(Math.min(op.index, pages.length), 0, op.page);
      else if (pages.indexOf(op.page) >= 0) pages.splice(pages.indexOf(op.page), 1);
      this.rebuildPages(false);
      if (insert) this.scrollToPage(pages.indexOf(op.page));
      return;
    }
    const index = pages.indexOf(op.page);
    if (index >= 0) this.markDirty(index);
  }

  // ---- pages --------------------------------------------------------------

  scrollToPage(index) {
    const pg = this.pages[index];
    if (!pg) return;
    const view = this.scroller.getBoundingClientRect();
    const r = pg.el.getBoundingClientRect();
    if (this.horizontal) this.scroller.scrollLeft += r.left - view.left - this.slotPad;
    else this.scroller.scrollTop += r.top - view.top - 12;
    this.updateVisible();
  }

  addPage() {
    if (this.brokenText != null) return;
    this.commitText();
    const here = this.doc.pages[this.current];
    const page = newPage(here ? here.bg : this.settings.template);
    const index = this.doc.pages.length ? this.current + 1 : 0;
    const op = { type: 'pageAdd', index, page };
    this.applyOp(op, false);
    this.pushUndo(op);
    this.changed();
  }

  deletePage() {
    this.commitText();
    const page = this.doc.pages[this.current];
    if (!page || this.brokenText != null) return;
    if (this.doc.pages.length === 1) {
      new Notice('最後の1ページは削除できません。');
      return;
    }
    const op = { type: 'pageDelete', index: this.current, page };
    this.applyOp(op, false);
    this.pushUndo(op);
    this.changed();
    new Notice('ページを削除しました。「元に戻す」で復元できます。');
  }

  // ---- reordering pages ----------------------------------------------------

  openSorter() {
    if (this.sorter || this.brokenText != null || !this.built) return;
    this.closePopover();
    this.commitText();
    this.clearSel();
    this.clearRegion();
    this.refreshSelBar();
    this.sorter = new PageSorter(this);
  }

  closeSorter() {
    if (!this.sorter) return;
    this.sorter.destroy();
    this.sorter = null;
  }

  /** Puts the pages in the order `order` (the same page objects), as one step that can be undone. */
  reorderPages(order) {
    if (this.brokenText != null) return;
    const op = { type: 'order', before: this.doc.pages.slice(), after: order.slice() };
    this.applyOp(op, false);
    this.pushUndo(op);
    this.changed();
  }

  /**
   * Orders the pages like `want`. Pages are found by id, so that a page that a sync gave a new
   * object meanwhile still goes to its place; a page `want` does not know stays near where it is.
   */
  applyOrder(want) {
    const pages = this.doc.pages;
    const before = pages.slice();
    const byId = new Map(pages.map((p) => [p.id, p]));
    const next = [];
    const taken = new Set();
    for (const w of want) {
      const p = byId.get(w.id);
      if (p && !taken.has(p)) {
        next.push(p);
        taken.add(p);
      }
    }
    before.forEach((p, i) => {
      if (!taken.has(p)) next.splice(Math.min(i, next.length), 0, p);
    });
    if (next.every((p, i) => p === before[i])) return;
    const here = before[this.current];
    pages.splice(0, pages.length, ...next);
    this.rebuildPages(false);
    const at = pages.indexOf(here);
    if (at >= 0) {
      this.current = at;
      this.scrollToPage(at);
      this.refreshToolbar();
    }
    // Links to a page of this note (#page=N) keep pointing at the same page.
    const moved = new Map();
    before.forEach((p, i) => {
      const j = pages.indexOf(p);
      if (j >= 0 && j !== i) moved.set(i + 1, j + 1);
    });
    if (moved.size && this.file && this.settings.relinkPages !== false) this.plugin.renumberPageLinks(this.file, moved);
  }

  setTemplate(bg) {
    const page = this.doc.pages[this.current];
    if (!page || page.bg === bg) return;
    const op = { type: 'template', page, from: page.bg, to: bg };
    this.applyOp(op, false);
    this.pushUndo(op);
    this.settings.template = bg;
    this.plugin.saveSoon();
    this.changed();
  }

  /** Puts this note's page (or all pages) into a Markdown note as images. */
  async insertIntoNote(all, rect) {
    this.commitText();
    if (!this.file) return;
    const plugin = this.plugin;
    const pending = plugin.pending.get(this.file.path);
    const indices = rect ? [rect.page] : all ? this.doc.pages.map((p, i) => i) : [this.current];
    const run = (note, anchor) => plugin.insertPages(this.file, this.doc, indices, note, anchor, this.contentEl.ownerDocument, rect || null)
      .then((ok) => {
        if (ok && pending) plugin.pending.delete(this.file.path);
      });
    if (pending) {
      const note = this.app.vault.getAbstractFileByPath(pending.notePath);
      if (note) {
        await run(note, pending.anchor);
        return;
      }
      plugin.pending.delete(this.file.path);
    }
    plugin.pickNote((note) => run(note, null));
  }

  /** Puts the part of the page around the lasso selection into a Markdown note. */
  insertSelIntoNote() {
    const rect = this.selRect();
    if (rect) this.insertIntoNote(false, rect);
  }

  /**
   * Copies an embed of the part of the page around the selection (like PDF++'s rectangle links):
   * pasted into any note, it shows that part and follows later changes.
   */
  async copySelEmbed(auto) {
    const rect = this.selRect();
    if (!rect || !this.file) return;
    const link = this.app.metadataCache.fileToLinktext(this.file, '', false);
    const w = this.settings.insertWidth > 0 ? Math.min(this.settings.insertWidth, rect.x1 - rect.x0) : 0;
    const text = `![[${link}#page=${rect.page + 1}&rect=${rectText(rect)}${w > 0 ? `|${w}` : ''}]]`;
    try {
      await navigator.clipboard.writeText(text);
      new Notice(auto ? '範囲の埋め込みをコピーしました。ノートに貼り付けてください。' : '選択した範囲の埋め込みをコピーしました。ノートに貼り付けてください。');
    } catch (err) {
      new Notice(`コピーできませんでした: ${errorMessage(err)}`);
    }
  }

  /** The range chosen with the range selection tool; null (and a hint) without one. */
  selRect() {
    if (this.region && this.doc.pages[this.region.page]) return Object.assign({}, this.region);
    new Notice('範囲選択ツールで、ノートに挿入する範囲を四角く囲んでください。');
    return null;
  }

  /** Every page of this note as a PDF beside it. */
  async exportPdf() {
    this.commitText();
    if (!this.file) return;
    await this.plugin.exportPdf(this.file, this.doc, this.contentEl.ownerDocument);
  }

  /** The range chosen with the range selection tool as a PNG beside the note. */
  async exportRegion() {
    const rect = this.selRect();
    const page = rect && this.doc.pages[rect.page];
    if (!page || !this.file) return;
    try {
      const blob = await renderPageBlob(this.contentEl.ownerDocument, page, { transparent: this.settings.insertTransparent, rect });
      const name = `${this.file.basename}-p${rect.page + 1}-範囲.png`;
      const path = await this.app.fileManager.getAvailablePathForAttachment(name, this.file.path);
      await this.app.vault.createBinary(path, await blob.arrayBuffer());
      new Notice(`画像を保存しました: ${path}`);
    } catch (err) {
      new Notice(`画像を保存できませんでした: ${errorMessage(err)}`);
    }
  }

  async exportPage() {
    this.commitText();
    const page = this.doc.pages[this.current];
    if (!page || !this.file) return;
    try {
      const blob = await renderPageBlob(this.contentEl.ownerDocument, page, { trim: false, transparent: false });
      const name = `${this.file.basename}-p${this.current + 1}.png`;
      const path = await this.app.fileManager.getAvailablePathForAttachment(name, this.file.path);
      await this.app.vault.createBinary(path, await blob.arrayBuffer());
      new Notice(`画像を保存しました: ${path}`);
    } catch (err) {
      new Notice(`画像を保存できませんでした: ${errorMessage(err)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Settings tab
// ---------------------------------------------------------------------------

/** Suggests the vault's folders under a text box. */
const FolderSuggest = obsidian.AbstractInputSuggest ? class extends obsidian.AbstractInputSuggest {
  constructor(app, inputEl) {
    super(app, inputEl);
    this.inputEl = inputEl;
  }

  getSuggestions(query) {
    const q = query.trim().toLowerCase();
    return this.app.vault.getAllLoadedFiles()
      .filter((f) => f instanceof TFolder && f.path !== '/' && f.path.toLowerCase().includes(q))
      .map((f) => f.path).sort().slice(0, 50);
  }

  renderSuggestion(path, el) {
    el.setText(path);
  }

  selectSuggestion(path) {
    this.inputEl.value = path;
    this.inputEl.dispatchEvent(new Event('input'));
    this.close();
  }
} : null;

class TegakiSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    const save = () => this.plugin.saveSettings();
    containerEl.empty();

    new Setting(containerEl).setName('指で描く')
      .setDesc('オフのとき、ペン（Apple Pencil）だけが線を描き、指はスクロールと拡大縮小になります。')
      .addToggle((tg) => tg.setValue(s.fingerDraw).onChange((v) => {
        s.fingerDraw = v;
        save();
      }));

    new Setting(containerEl).setName('ページの並び')
      .setDesc('ページを縦に並べてスクロールするか、1ページずつ表示して左右にめくるか。ノートのメニューからも切り替えられます。')
      .addDropdown((dd) => dd.addOptions(SCROLL_DIRS).setValue(s.scrollDir).onChange((v) => {
        s.scrollDir = v;
        save();
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
          if (leaf.view instanceof TegakiView && leaf.view.built) leaf.view.applyScrollDir(leaf.view.current);
        }
      }));

    new Setting(containerEl).setName('長押しで図形補正')
      .setDesc('図形補正ボタンがオンのとき、線を書き終えたところでペンを止めたままにすると、直線・矢印（直線・弧）・円・四角形・三角形などに整えます。図形はそのままペンを動かすと大きさを変えられます（矢印を除く）。')
      .addToggle((tg) => tg.setValue(s.holdToSnap).onChange((v) => {
        s.holdToSnap = v;
        save();
      }));

    new Setting(containerEl).setName('図形補正までの時間')
      .setDesc('ペンを止めてから補正されるまでの時間（ミリ秒）。')
      .addSlider((sl) => sl.setLimits(300, 1200, 50).setValue(s.holdMs).setDynamicTooltip().onChange((v) => {
        s.holdMs = v;
        save();
      }));

    new Setting(containerEl).setName('文字入力の横幅')
      .setDesc('新しく作る文字入力の枠の幅を、全角の文字数で決めます（ページの右端より先には広がりません）。作った後も右端のつまみで変えられます。')
      .addSlider((sl) => sl.setLimits(5, 60, 1).setValue(s.textChars).setDynamicTooltip().onChange((v) => {
        s.textChars = v;
        save();
      }));

    new Setting(containerEl).setName('並び替えたページへのリンクを合わせる')
      .setDesc('ページを並び替えたとき、ほかのノートにある「#page=番号」のリンク・埋め込みを、同じページを指すように書き換えます。')
      .addToggle((tg) => tg.setValue(s.relinkPages !== false).onChange((v) => {
        s.relinkPages = v;
        save();
      }));

    new Setting(containerEl).setName('文字入力でマークダウン記法を使う')
      .setDesc('# 見出し、- 箇条書き、- [ ] チェックボックス、> 引用、--- 区切り線、**太字**、*斜体*、~~取り消し線~~、==ハイライト==、`コード` を、その見た目で表示します（記号は編集中だけ見えます）。オフにすると入力したとおりに表示します。')
      .addToggle((tg) => tg.setValue(s.markdownText !== false).onChange((v) => {
        s.markdownText = v;
        markdownText = v;
        layoutCache.clear();
        embedCache.clear();
        save();
        this.plugin.redrawViews();
      }));

    new Setting(containerEl).setName('ノートへの挿入のしかた')
      .setDesc('「埋め込み」は PDF と同じ ![[ファイル.tegaki]] の形で、手書きを編集すると挿入したノートの表示も変わります。「画像」は、その時点の PNG 画像を挿入します。')
      .addDropdown((dd) => dd.addOptions({ embed: '埋め込み（PDFと同じ）', image: '画像（PNG）' }).setValue(s.insertMode).onChange((v) => {
        s.insertMode = v;
        save();
      }));

    new Setting(containerEl).setName('埋め込みの高さ')
      .setDesc('ノートに埋め込んだ手書きの表示の高さ（px）。ページは、この枠の中でスクロールして見ます。')
      .addSlider((sl) => sl.setLimits(200, 1000, 20).setValue(s.embedHeight).setDynamicTooltip().onChange((v) => {
        s.embedHeight = v;
        save();
      }));

    new Setting(containerEl).setName('図形補正の診断を表示')
      .setDesc('図形補正がオンなのに線が補正されなかったとき、判定に使った数値を画面に表示します。補正されない原因の調査用です。')
      .addToggle((tg) => tg.setValue(s.shapeDebug).onChange((v) => {
        s.shapeDebug = v;
        save();
      }));

    new Setting(containerEl).setName('右クリックメニューに挿入項目を表示')
      .setDesc('ノートの編集画面で右クリックしたとき、「新しい手書きを描いて挿入」「手書きノートから挿入」を出します。コマンドパレットからは、いつでも使えます。')
      .addToggle((tg) => tg.setValue(s.contextMenu).onChange((v) => {
        s.contextMenu = v;
        save();
      }));

    new Setting(containerEl).setName('ノートに挿入する画像の幅')
      .setDesc('手書きをノートに挿入したときの表示幅（px）。0 のときは画像の大きさのままです。')
      .addSlider((sl) => sl.setLimits(0, 1200, 50).setValue(s.insertWidth).setDynamicTooltip().onChange((v) => {
        s.insertWidth = v;
        save();
      }));

    new Setting(containerEl).setName('書いた部分だけを挿入')
      .setDesc('オンのとき、ページの余白を切り取って、書いた部分だけの画像にします。オフのときは、ページ全体です。')
      .addToggle((tg) => tg.setValue(s.insertTrim).onChange((v) => {
        s.insertTrim = v;
        save();
      }));

    new Setting(containerEl).setName('挿入する画像の背景を透明にする')
      .setDesc('オンのとき、用紙の白地と罫線を入れません。暗いテーマでは、黒い線が見えにくくなります。')
      .addToggle((tg) => tg.setValue(s.insertTransparent).onChange((v) => {
        s.insertTransparent = v;
        save();
      }));

    new Setting(containerEl).setName('新しいノートの用紙')
      .addDropdown((dd) => dd.addOptions(TEMPLATES).setValue(s.template).onChange((v) => {
        s.template = v;
        save();
      }));

    new Setting(containerEl).setName('新しいノートの作成場所')
      .setDesc('リボン・コマンド・ノートの右クリックから作る手書きノートの置き場所。フォルダーの右クリックから作るときは、そのフォルダーに作ります。')
      .addDropdown((dd) => dd.addOptions(FOLDER_MODES).setValue(s.folderMode).onChange((v) => {
        s.folderMode = v;
        save();
        this.display();
      }));

    if (s.folderMode === 'folder') {
      new Setting(containerEl).setName('既定のフォルダー')
        .setDesc('Vault 内のフォルダー（例: 手書き、授業/手書き）。無ければ自動で作ります。空欄なら今開いているファイルと同じフォルダーに作ります。')
        .addText((tx) => {
          tx.setPlaceholder('手書き').setValue(s.folder).onChange((v) => {
            s.folder = v.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
            save();
          });
          if (obsidian.AbstractInputSuggest) new FolderSuggest(this.app, tx.inputEl);
        });
    }
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/**
 * Page images of embedded handwriting, shared by every embed of the same file: a page that did not
 * change is not drawn again when the file is saved. Key: path|page|options -> { k: page JSON, blob }.
 */
const embedCache = new Map();
const EMBED_CACHE_MAX = 300;

async function embedPageBlob(ownerDoc, path, i, raw, opts) {
  const key = `${path}|${i}|${opts.trim ? 1 : 0}${opts.transparent ? 1 : 0}|${opts.rect ? rectText(opts.rect) : ''}`;
  const k = JSON.stringify(raw);
  const hit = embedCache.get(key);
  if (hit && hit.k === k) {
    // Most recently used last, so that the oldest go first when the cache is full.
    embedCache.delete(key);
    embedCache.set(key, hit);
    return hit.blob;
  }
  const page = decodePage(raw);
  const blob = renderPageBlob(ownerDoc, page, opts);
  const entry = { k, blob };
  embedCache.delete(key);
  embedCache.set(key, entry);
  while (embedCache.size > EMBED_CACHE_MAX) embedCache.delete(embedCache.keys().next().value);
  try {
    await blob;
  } catch (err) {
    if (embedCache.get(key) === entry) embedCache.delete(key);
    throw err;
  }
  // A picture whose images could not be loaded is drawn again next time.
  if (page.images.some((im) => imageEntry(im.p).state !== 'ready') && embedCache.get(key) === entry) embedCache.delete(key);
  return blob;
}

/** A handwriting file shown inside a note, like an embedded PDF: all pages, or one with #page=N. */
class TegakiEmbed extends Component {
  constructor(plugin, ctx, file, subpath) {
    super();
    this.plugin = plugin;
    this.ctx = ctx;
    this.file = file;
    this.subpath = subpath || '';
    this.el = ctx.containerEl;
    this.urls = [];
    this.timer = 0;
    this.visible = true; // until the observer says otherwise
    this.stale = false; // the file changed while the embed was out of sight
    this.lastText = null;
    this.queue = Promise.resolve();
  }

  onload() {
    this.registerEvent(this.plugin.app.vault.on('modify', (f) => {
      if (f.path !== this.file.path) return;
      clearTimeout(this.timer);
      // Out of sight (another tab, scrolled away, a hidden window), it is brought up to date when shown.
      if (!this.visible) {
        this.stale = true;
        return;
      }
      // Saves come every couple of seconds while writing: the picture follows once they settle a little.
      this.timer = setTimeout(() => this.update(), 1200);
    }));
    const win = this.el.ownerDocument.defaultView || window;
    if (typeof win.IntersectionObserver === 'function') {
      this.observer = new win.IntersectionObserver((entries) => {
        const shown = entries.some((e) => e.isIntersecting);
        this.visible = shown;
        if (shown && this.stale) {
          this.stale = false;
          this.update();
        }
      }, { rootMargin: '200px' });
      this.observer.observe(this.el);
    }
  }

  onunload() {
    clearTimeout(this.timer);
    if (this.observer) this.observer.disconnect();
    this.observer = null;
    this.revoke();
  }

  revoke() {
    for (const u of this.urls) URL.revokeObjectURL(u);
    this.urls = [];
  }

  loadFile() {
    this.el.addClass('tegaki-embed');
    return this.update();
  }

  /** One render at a time; a request made during one runs once it is done. */
  update() {
    this.queue = this.queue.then(() => this.render(), () => this.render());
    return this.queue;
  }

  async render() {
    const el = this.el;
    const s = this.plugin.settings;
    try {
      const text = await this.plugin.app.vault.read(this.file);
      if (text === this.lastText && el.querySelector('.tegaki-embed-pages')) return;
      let pages;
      if (!text.trim()) pages = [newPage(s.template)];
      else {
        const raw = JSON.parse(text);
        if (!raw || !Array.isArray(raw.pages)) throw new Error('pages がありません');
        pages = raw.pages.length ? raw.pages : [newPage(s.template)];
      }
      const m = /page=(\d+)/.exec(this.subpath);
      const only = m ? Math.min(pages.length, Math.max(1, Number(m[1]))) - 1 : -1;
      // #page=N&rect=x0,y0,x1,y1: only that part of the page (a lasso selection put into the note).
      const rect = only >= 0 ? parseRect(this.subpath) : null;
      const attr = Number(el.getAttribute('width')) || (s.insertWidth > 0 ? (rect ? Math.min(s.insertWidth, Math.round(rect.x1 - rect.x0)) : s.insertWidth) : 0);
      const opts = { trim: s.insertTrim, transparent: s.insertTransparent, rect };
      el.toggleClass('tegaki-embed-part', !!rect);
      const wrap = el.ownerDocument.createElement('div');
      wrap.className = 'tegaki-embed-pages';
      wrap.style.maxHeight = `${s.embedHeight}px`;
      const urls = [];
      for (let i = 0; i < pages.length; i++) {
        if (only >= 0 && i !== only) continue;
        const blob = await embedPageBlob(el.ownerDocument, this.file.path, i, pages[i], opts);
        const url = URL.createObjectURL(blob);
        urls.push(url);
        const img = el.ownerDocument.createElement('img');
        img.src = url;
        img.className = 'tegaki-embed-img';
        const shown = attr || blob.cssWidth;
        img.style.width = `${shown}px`;
        img.style.aspectRatio = `${blob.cssWidth} / ${blob.cssHeight}`;
        wrap.appendChild(img);
      }
      const open = el.ownerDocument.createElement('div');
      open.className = 'tegaki-embed-open clickable-icon';
      open.setAttribute('aria-label', '手書きノートを開いて編集');
      safeIcon(open, ['pencil', 'pen-tool']);
      open.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const leaf = this.plugin.app.workspace.getLeaf('tab');
        leaf.openFile(this.file).then(() => {
          // An embed of one page (or part of one) opens the note at that page.
          const v = leaf.view;
          if (only > 0 && v instanceof TegakiView) setTimeout(() => v.goToPage(only), 300);
        });
      });
      // An update keeps the page that was being read.
      const old = el.querySelector('.tegaki-embed-pages');
      const top = old ? old.scrollTop : 0;
      const left = old ? old.scrollLeft : 0;
      this.revoke();
      this.urls = urls;
      this.lastText = text;
      el.replaceChildren(wrap, open);
      if (old) {
        wrap.scrollTop = top;
        wrap.scrollLeft = left;
      }
    } catch (err) {
      this.lastText = null;
      el.setText(`手書きを表示できません: ${errorMessage(err)}`);
    }
  }
}

class ConfirmModal extends Modal {
  constructor(app, title, message, okText, onOk) {
    super(app);
    this.titleText = title;
    this.message = message;
    this.okText = okText;
    this.onOk = onOk;
  }

  onOpen() {
    this.titleEl.setText(this.titleText);
    this.contentEl.createEl('p', { text: this.message });
    const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
    row.createEl('button', { text: 'キャンセル' }).addEventListener('click', () => this.close());
    const ok = row.createEl('button', { text: this.okText, cls: 'mod-warning' });
    ok.addEventListener('click', () => {
      this.close();
      this.onOk();
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

class ListPicker extends FuzzySuggestModal {
  constructor(app, placeholder, items, onChoose) {
    super(app);
    this.items = items;
    this.onChoose = onChoose;
    this.setPlaceholder(placeholder);
  }

  getItems() {
    return this.items;
  }

  getItemText(item) {
    return item.label;
  }

  onChooseItem(item) {
    this.onChoose(item.value);
  }
}

class TegakiPlugin extends Plugin {
  async onload() {
    appRef = this.app;
    await this.loadSettings();
    this.pending = new Map(); // tegaki file path -> { notePath, anchor } for a drawing started from a note
    this.saveSoon = obsidian.debounce(() => this.saveSettings(), 600, true);

    this.registerView(VIEW_TYPE, (leaf) => new TegakiView(leaf, this));
    this.registerExtensions([EXT], VIEW_TYPE);

    // ![[x.tegaki]] in a note: shown like an embedded PDF.
    const registry = this.app.embedRegistry;
    if (registry && typeof registry.registerExtensions === 'function') {
      try {
        registry.registerExtensions([EXT], (ctx, file, subpath) => new TegakiEmbed(this, ctx, file, subpath));
        this.register(() => registry.unregisterExtensions([EXT]));
      } catch (err) {
        console.error('Tegaki Notes: embed registration failed', err);
      }
    }
    // Fallback where an embed is left as a plain placeholder.
    this.registerMarkdownPostProcessor((root, mctx) => {
      for (const node of Array.from(root.querySelectorAll('.internal-embed'))) {
        const src = node.getAttribute('src') || '';
        const [path, ...rest] = src.split('#');
        if (!path.toLowerCase().endsWith(`.${EXT}`) || node.classList.contains('tegaki-embed')) continue;
        const file = this.app.metadataCache.getFirstLinkpathDest(path, mctx.sourcePath);
        if (!(file instanceof TFile)) continue;
        const embed = new TegakiEmbed(this, { containerEl: node }, file, rest.join('#'));
        mctx.addChild(embed);
        embed.loadFile();
      }
    });

    this.addRibbonIcon('pen-tool', '新しい手書きノート', () => this.createNote());
    this.addCommand({ id: 'new-note', name: '新しい手書きノートを作成', callback: () => this.createNote() });
    this.addCommand({
      id: 'sort-pages',
      name: '手書きノートのページを並び替える',
      checkCallback: (checking) => {
        const v = this.app.workspace.getActiveViewOfType(TegakiView);
        if (!v || !v.built) return false;
        if (!checking) v.openSorter();
        return true;
      },
    });
    this.addCommand({
      id: 'draw-and-insert',
      name: '新しい手書きを描いて、このノートに挿入',
      editorCallback: (editor, view) => this.drawForNote(editor, view),
    });
    this.addCommand({
      id: 'insert-existing',
      name: '手書きノートから、このノートに挿入',
      editorCallback: (editor, view) => this.insertExisting(editor, view),
    });
    this.addCommand({
      id: 'edit-pdf',
      name: 'このノートの PDF を手書きで編集',
      editorCallback: (editor, view) => this.editPdfInNote(editor, view),
    });
    this.addCommand({
      id: 'replace-pdf',
      name: 'このノートの PDF を手書きノートに置き換える（PDF は削除）',
      editorCallback: (editor, view) => this.replacePdfInNote(editor, view),
    });
    this.addCommand({
      id: 'replace-pdf-file',
      name: '開いている PDF を手書きノートに置き換える（PDF は削除）',
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!(f instanceof TFile) || f.extension.toLowerCase() !== 'pdf') return false;
        if (!checking) this.confirmReplacePdf(f);
        return true;
      },
    });
    this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor, view) => {
      if (view && view.file && this.pdfEmbeds(editor, view.file).length) {
        menu.addItem((item) => item.setTitle('PDF を手書きで編集').setIcon('file-pen-line')
          .onClick(() => this.editPdfInNote(editor, view)));
        menu.addItem((item) => item.setTitle('PDF を手書きノートに置き換える（PDF は削除）').setIcon('replace')
          .onClick(() => this.replacePdfInNote(editor, view)));
      }
    }));
    this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor, view) => {
      if (!this.settings.contextMenu || !view || !view.file) return;
      menu.addItem((item) => item.setTitle('新しい手書きを描いて挿入').setIcon('pen-tool')
        .onClick(() => this.drawForNote(editor, view)));
      menu.addItem((item) => item.setTitle('手書きノートから挿入').setIcon('image-plus')
        .onClick(() => this.insertExisting(editor, view)));
    }));
    // Dragging a handwriting file from the file list into a note embeds it, as it does for a PDF.
    // Caught before the editor turns the drop into a plain [[link]].
    // Even if the drop cannot be caught, a handwriting file being dragged turns any link it creates into an embed.
    this.registerDomEvent(document, 'dragstart', (evt) => {
      const el = evt.target instanceof Element ? evt.target.closest('[data-path]') : null;
      const path = el ? el.getAttribute('data-path') || '' : '';
      if (path.toLowerCase().endsWith(`.${EXT}`)) this.watchEditors(120000);
    }, true);
    this.registerDomEvent(document, 'dragend', () => {
      if (this.dropWatch) this.watchEditors(2000);
    }, true);
    this.registerDomEvent(document, 'drop', (evt) => {
      if (evt.defaultPrevented) return;
      const target = evt.target instanceof Element ? evt.target : null;
      if (!target || !target.closest('.cm-editor')) return;
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!view || !view.file || !view.editor || !view.contentEl.contains(target)) return;
      // Whatever the drop turns into, a plain [[x.tegaki]] link that appears from it is made an embed.
      if (!this.dropWatch) this.watchEditors(1500);
      let file = null;
      const drag = this.app.dragManager && this.app.dragManager.draggable;
      const dragged = drag && (drag.file || (drag.files && drag.files[0]));
      if (dragged instanceof TFile && dragged.extension === EXT) file = dragged;
      if (!file && evt.dataTransfer) {
        const m = /^!?\[\[([^\]|#]+\.tegaki)(?:[|#][^\]]*)?\]\]$/i.exec((evt.dataTransfer.getData('text/plain') || '').trim());
        if (m) file = this.app.metadataCache.getFirstLinkpathDest(m[1], view.file.path);
      }
      if (!(file instanceof TFile) || file.extension !== EXT) return;
      evt.preventDefault();
      evt.stopPropagation();
      this.embedAt(view.editor, view.file, file, evt);
    }, true);
    this.registerEvent(this.app.workspace.on('editor-drop', (evt, editor, info) => {
      if (evt.defaultPrevented) return;
      const drag = this.app.dragManager && this.app.dragManager.draggable;
      const file = drag && (drag.file || (drag.files && drag.files[0]));
      if (!(file instanceof TFile) || file.extension !== EXT || !info || !info.file) return;
      evt.preventDefault();
      this.embedAt(editor, info.file, file, evt);
    }));
    this.registerEvent(this.app.workspace.on('editor-change', (editor) => {
      const w = this.dropWatch;
      if (!w) return;
      if (Date.now() > w.until) {
        this.dropWatch = null;
        return;
      }
      if (!w.snaps.has(editor)) return;
      const before = w.snaps.get(editor);
      const re = /(^|[^!])\[\[([^\]\n|#]+\.tegaki)\]\]/gi;
      const known = new Map();
      for (const m of before.matchAll(re)) known.set(m[2], (known.get(m[2]) || 0) + 1);
      const found = [];
      for (const m of editor.getValue().matchAll(re)) {
        if (known.get(m[2]) > 0) {
          known.set(m[2], known.get(m[2]) - 1);
          continue;
        }
        found.push({ at: m.index + m[1].length, link: m[2] });
      }
      if (!found.length) return;
      w.snaps.set(editor, editor.getValue());
      const width = this.settings.insertWidth > 0 ? `|${this.settings.insertWidth}` : '';
      for (const f of found.reverse()) {
        editor.replaceRange(`![[${f.link}${width}]]`, editor.offsetToPos(f.at), editor.offsetToPos(f.at + f.link.length + 4));
      }
    }));
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'pdf') return;
      menu.addItem((item) => item.setTitle('手書きで編集（書き込み用のコピーを開く）').setIcon('file-pen-line')
        .onClick(() => this.openPdfCopy(file, null)));
      menu.addItem((item) => item.setTitle('手書きノートに置き換える（PDF は削除）').setIcon('replace')
        .onClick(() => this.confirmReplacePdf(file)));
    }));
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (!(file instanceof TFile) || file.extension !== EXT) return;
      menu.addItem((item) => item.setTitle('PDF として出力').setIcon('file-output')
        .onClick(() => this.exportPdfOf(file)));
    }));
    this.addCommand({
      id: 'export-pdf',
      name: '手書きノートを PDF として出力',
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!(f instanceof TFile) || f.extension !== EXT) return false;
        if (!checking) this.exportPdfOf(f);
        return true;
      },
    });
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (!(file instanceof TFolder)) return;
      menu.addItem((item) => item.setTitle('新しい手書きノート').setIcon('pen-tool')
        .onClick(() => this.createNote(file.path)));
    }));
    this.addSettingTab(new TegakiSettingTab(this.app, this));

    // Images that are moved or renamed: the handwriting notes that show them are pointed at the new place.
    this.renameQueue = new Map(); // old path -> new path, written into the notes shortly
    this.renameTimer = 0;
    this.register(() => clearTimeout(this.renameTimer));
    this.registerEvent(this.app.vault.on('create', () => forgetFileIndex()));
    this.registerEvent(this.app.vault.on('delete', (f) => {
      forgetFileIndex();
      if (f instanceof TFile) forgetImage(f.path);
    }));
    this.registerEvent(this.app.vault.on('modify', (f) => {
      if (f instanceof TFile && imageCache.has(f.path) && f.extension !== EXT) this.refreshImage(f.path);
    }));
    this.registerEvent(this.app.vault.on('rename', (f, old) => this.onFileRenamed(f, old)));
    this.addCommand({
      id: 'repair-image-links',
      name: '手書きノートの画像のリンク切れを修復',
      callback: () => this.repairImageLinks(),
    });
  }

  /** An image changed on disk: it is read again and the pages showing it are drawn again. */
  refreshImage(path) {
    forgetImage(path);
    imageEntry(path);
  }

  /** True when the sync plugin moved this file because it was moved on another device. */
  isSyncWrite(path) {
    const plugins = this.app.plugins && this.app.plugins.plugins;
    const rs = plugins && plugins['realtime-sync'];
    try {
      return !!(rs && typeof rs.isRemoteWrite === 'function' && rs.isRemoteWrite(path));
    } catch (err) {
      return false;
    }
  }

  onFileRenamed(f, old) {
    forgetFileIndex();
    if (f instanceof TFile) {
      movedFiles.set(old, f.path);
      movedFiles.delete(f.path);
    }
    // Images shown under the old path are looked up again (they are found at the new one).
    for (const key of Array.from(imageCache.keys())) {
      if (key === old || key.startsWith(`${old}/`) || key === f.path) imageCache.delete(key);
    }
    if (f instanceof TFile && f.extension === EXT) return;
    // Moved by the sync because it was moved on another device: that device updates the notes, and
    // its changes arrive here on their own. Doing it here too would edit the same notes twice.
    if (this.isSyncWrite(f.path) || this.isSyncWrite(old)) {
      this.redrawOpenViews();
      return;
    }
    this.renameQueue.set(old, f.path);
    clearTimeout(this.renameTimer);
    this.renameTimer = window.setTimeout(() => this.applyRenames(), 700);
  }

  /** Every open handwriting note draws its images again. */
  redrawOpenViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const view = leaf.view;
      if (view instanceof TegakiView && view.doc) {
        view.doc.pages.forEach((page, i) => {
          if (page.images && page.images.length) view.markDirty(i);
        });
      }
    }
  }

  /** Writes the new places of moved images into every handwriting note that shows them. */
  async applyRenames() {
    const moves = Array.from(this.renameQueue.entries());
    this.renameQueue.clear();
    if (!moves.length) return;
    const mapPath = (p) => {
      for (const [from, to] of moves) {
        if (p === from) return to;
        if (p.startsWith(`${from}/`)) return to + p.slice(from.length);
      }
      return null;
    };
    const changed = await this.rewriteImagePaths((p) => mapPath(p), moves.map(([from]) => from));
    if (changed) console.log(`Tegaki Notes: 移動した画像の場所を ${changed} 個の手書きノートで更新しました。`);
  }

  /** Repairs every image that cannot be found where its note says, by looking for it by name. */
  async repairImageLinks() {
    const vault = this.app.vault;
    const changed = await this.rewriteImagePaths((p) => {
      if (vault.getAbstractFileByPath(p) instanceof TFile) return null;
      const f = resolveImageFile(p);
      return f ? f.path : null;
    }, null);
    new Notice(changed ? `${changed} 個の手書きノートの画像リンクを修復しました。` : '修復が必要な画像リンクはありませんでした。');
  }

  /**
   * Changes the image paths of all handwriting notes with `mapPath` (null keeps a path).
   * `hints`, when given, are strings one of which a note must contain to be read at all.
   * Returns how many notes were changed.
   */
  async rewriteImagePaths(mapPath, hints) {
    const vault = this.app.vault;
    const needles = hints ? hints.map((x) => JSON.stringify(x).slice(1, -1)) : null;
    const open = new Map();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const view = leaf.view;
      if (view instanceof TegakiView && view.file) open.set(view.file.path, view);
    }
    let count = 0;
    for (const file of vault.getFiles()) {
      if (file.extension !== EXT) continue;
      try {
        const view = open.get(file.path);
        if (view && view.brokenText == null && view.doc) {
          // An open note is changed where it is shown and saved from there, so nothing drawn is lost.
          let hit = false;
          view.doc.pages.forEach((page, i) => {
            let pageHit = false;
            for (const im of page.images || []) {
              const to = mapPath(im.p);
              if (to && to !== im.p) {
                im.p = to;
                pageHit = true;
              }
            }
            if (pageHit) {
              hit = true;
              view.markDirty(i);
            }
          });
          if (hit) {
            view.requestSave();
            count++;
          }
          continue;
        }
        if (needles) {
          const text = await vault.cachedRead(file);
          if (!needles.some((n) => text.includes(n))) continue;
        }
        let hit = false;
        await vault.process(file, (data) => {
          let raw;
          try {
            raw = JSON.parse(data);
          } catch (err) {
            return data;
          }
          if (!raw || !Array.isArray(raw.pages)) return data;
          for (const page of raw.pages) {
            for (const im of (page && Array.isArray(page.images) ? page.images : [])) {
              if (!im || typeof im.p !== 'string') continue;
              const to = mapPath(im.p);
              if (to && to !== im.p) {
                im.p = to;
                hit = true;
              }
            }
          }
          return hit ? JSON.stringify(raw) : data;
        });
        if (hit) count++;
      } catch (err) {
        console.error('Tegaki Notes: image path update failed', file.path, err);
      }
    }
    return count;
  }

  async loadSettings() {
    const saved = (await this.loadData()) || {};
    const s = Object.assign({}, DEFAULT_SETTINGS, saved);
    s.tools = {};
    for (const key of Object.keys(DEFAULT_SETTINGS.tools)) {
      s.tools[key] = Object.assign({}, DEFAULT_SETTINGS.tools[key], saved.tools ? saved.tools[key] : null);
    }
    if (!ERASER_MODES[s.tools.eraser.mode]) s.tools.eraser.mode = 'normal';
    s.customColors = Array.isArray(saved.customColors) ? saved.customColors.filter((c) => typeof c === 'string') : [];
    if (!TOOLS[s.tool]) s.tool = 'fountain';
    if (!TOOLS[s.lastPen] || s.lastPen === 'eraser') s.lastPen = 'fountain';
    if (!TEMPLATES[s.template]) s.template = 'ruled';
    if (!SCROLL_DIRS[s.scrollDir]) s.scrollDir = 'vertical';
    if (!(Number(s.textChars) >= 2)) s.textChars = DEFAULT_SETTINGS.textChars;
    if (!FOLDER_MODES[s.folderMode]) s.folderMode = saved.folder ? 'folder' : 'current'; // 1.10.10 and before: a folder given was always used
    this.settings = s;
    markdownText = s.markdownText !== false;
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  /** Remembers the text of every open note, so that a link created by a drop can be recognized. */
  watchEditors(ms) {
    const old = this.dropWatch;
    const snaps = old ? old.snaps : new Map();
    if (!old) {
      for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
        if (leaf.view && leaf.view.editor) snaps.set(leaf.view.editor, leaf.view.editor.getValue());
      }
    }
    this.dropWatch = { until: Date.now() + ms, snaps };
  }

  /** Writes an embed of the handwriting file where it was dropped (or at the cursor). */
  embedAt(editor, note, file, evt) {
    const width = this.settings.insertWidth > 0 ? `|${this.settings.insertWidth}` : '';
    const text = `![[${this.app.metadataCache.fileToLinktext(file, note.path, false)}${width}]]\n`;
    let pos = null;
    try {
      const offset = editor.cm && editor.cm.posAtCoords({ x: evt.clientX, y: evt.clientY });
      if (typeof offset === 'number') pos = editor.offsetToPos(offset);
    } catch (err) {
      pos = null;
    }
    pos = pos || editor.getCursor();
    const before = (editor.getLine(pos.line) || '').slice(0, pos.ch).trim();
    editor.replaceRange(`${before ? '\n' : ''}${text}`, pos);
  }

  /** The PDFs embedded in the note: { file, from, to } with the offsets of each ![[...pdf]] in the text. */
  pdfEmbeds(editor, note) {
    const text = editor.getValue();
    const out = [];
    const re = /!\[\[([^\]\n|#]+\.pdf)(?:#[^\]\n|]*)?(?:\|[^\]\n]*)?\]\]|!\[[^\]\n]*\]\(([^)\n]+\.pdf)\)/gi;
    for (const m of text.matchAll(re)) {
      const link = decodeURIComponent((m[1] || m[2] || '').trim());
      const file = this.app.metadataCache.getFirstLinkpathDest(link, note.path);
      if (file instanceof TFile) out.push({ file, from: m.index, to: m.index + m[0].length });
    }
    return out;
  }

  /** Turns an embedded PDF of the note into a handwriting note that shows it, and puts that in its place. */
  editPdfInNote(editor, view) {
    const note = view.file;
    if (!note) return;
    const embeds = this.pdfEmbeds(editor, note);
    if (!embeds.length) {
      new Notice('このノートには PDF が埋め込まれていません。');
      return;
    }
    const run = async (em) => {
      const tegaki = await this.openPdfCopy(em.file, note);
      if (!tegaki) return;
      // Put the handwriting version where the PDF was (the PDF itself is kept as it is).
      const cur = this.pdfEmbeds(editor, note).find((e) => e.file === em.file && e.from === em.from) || em;
      const width = this.settings.insertWidth > 0 ? `|${this.settings.insertWidth}` : '';
      const link = this.app.metadataCache.fileToLinktext(tegaki, note.path, false);
      editor.replaceRange(`![[${link}${width}]]`, editor.offsetToPos(cur.from), editor.offsetToPos(cur.to));
      new Notice(`ノートの「${em.file.name}」を、書き込みできる手書きノートに置き換えました。元の PDF はそのまま残っています。`);
    };
    if (embeds.length === 1) {
      run(embeds[0]);
      return;
    }
    new ListPicker(this.app, '手書きで編集する PDF を選択', embeds.map((em, i) => ({ label: `${i + 1}. ${em.file.path}`, value: em })), run).open();
  }

  /**
   * Opens the handwriting copy of a PDF (made beside it the first time) for writing on.
   * Returns the handwriting file, or null.
   */
  async openPdfCopy(pdf, fromNote) {
    try {
      const folder = pdf.parent && pdf.parent.path !== '/' ? `${pdf.parent.path}/` : '';
      const path = normalizePath(`${folder}${pdf.basename}.${EXT}`);
      let file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) {
        const { pages, count, total } = await pdfToPages(this.app, await this.app.vault.readBinary(pdf), pdf.name, path, document);
        file = await this.app.vault.create(path, serializeDoc({ pages }));
        if (total > count) new Notice(`PDF が長いため、先頭の ${count} ページだけを読み込みました。`);
      }
      const leaf = fromNote ? this.app.workspace.getLeaf('split', 'vertical') : this.app.workspace.getLeaf('tab');
      await leaf.openFile(file);
      return file;
    } catch (err) {
      new Notice(`PDF を手書きで開けませんでした: ${errorMessage(err)}`);
      return null;
    }
  }

  /** The note's embedded PDFs: the user picks one (if several) and it is replaced after confirming. */
  replacePdfInNote(editor, view) {
    const note = view.file;
    if (!note) return;
    const files = [];
    for (const em of this.pdfEmbeds(editor, note)) if (!files.includes(em.file)) files.push(em.file);
    if (!files.length) {
      new Notice('このノートには PDF が埋め込まれていません。');
      return;
    }
    if (files.length === 1) {
      this.confirmReplacePdf(files[0]);
      return;
    }
    new ListPicker(this.app, '手書きノートに置き換える PDF を選択', files.map((f, i) => ({ label: `${i + 1}. ${f.path}`, value: f })),
      (f) => this.confirmReplacePdf(f)).open();
  }

  confirmReplacePdf(pdf) {
    const links = this.notesLinking(pdf).length;
    new ConfirmModal(this.app, 'PDF を手書きノートに置き換える',
      `「${pdf.name}」の全ページを画像にして手書きノート（.${EXT}）にし、` +
      (links ? `${links} 個のノートにある PDF へのリンクを手書きノートに書き換えて、` : '') +
      'PDF はごみ箱に移します。',
      '置き換える', () => this.replacePdf(pdf)).open();
  }

  /** Markdown files that link to or embed the file. */
  notesLinking(target) {
    const out = [];
    const all = this.app.metadataCache.resolvedLinks || {};
    for (const src of Object.keys(all)) {
      if (!all[src] || !all[src][target.path]) continue;
      const f = this.app.vault.getAbstractFileByPath(src);
      if (f instanceof TFile && f.extension === 'md') out.push(f);
    }
    return out;
  }

  /**
   * Makes a handwriting note of every page of the PDF (or completes the copy made earlier by
   * "手書きで編集"), points every link to the PDF at it, and moves the PDF to the trash.
   * The PDF is kept if anything goes wrong before the end.
   */
  async replacePdf(pdf) {
    try {
      const folder = pdf.parent && pdf.parent.path !== '/' ? `${pdf.parent.path}/` : '';
      const path = normalizePath(`${folder}${pdf.basename}.${EXT}`);
      const buf = await this.app.vault.readBinary(pdf);
      let file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) {
        // The copy made earlier keeps what was written on it; pages it lacks (the 60-page limit) are added.
        const doc = parseDoc(await this.app.vault.read(file), this.settings.template);
        const pdfjs = await obsidian.loadPdfJs();
        const probe = await pdfjs.getDocument({ data: new Uint8Array(buf.slice(0)) }).promise;
        const total = probe.numPages;
        if (probe.destroy) probe.destroy();
        const have = doc.pages.filter((pg) => pg.images.some((im) => /-\d+(?: \d+)?\.png$/i.test(im.p))).length;
        if (have < total) {
          const { pages } = await pdfToPages(this.app, buf, pdf.name, path, document, { from: have + 1, max: total });
          await this.app.vault.process(file, (text) => {
            const d = parseDoc(text, this.settings.template);
            d.pages.push(...pages);
            return serializeDoc(d);
          });
        }
      } else {
        if (file) throw new Error(`「${path}」が既にあります。`);
        const { pages, count, total } = await pdfToPages(this.app, buf, pdf.name, path, document, { max: Infinity });
        if (count < total) throw new Error('すべてのページを読み込めませんでした。');
        file = await this.app.vault.create(path, serializeDoc({ pages }));
      }
      const changed = await this.relinkPdf(pdf, file);
      if (this.app.fileManager.trashFile) await this.app.fileManager.trashFile(pdf);
      else await this.app.vault.trash(pdf, true);
      new Notice(`「${pdf.name}」を手書きノート「${file.name}」に置き換えました` +
        (changed ? `（${changed} 個のノートのリンクを書き換え）` : '') + '。PDF はごみ箱に移しました。');
      return file;
    } catch (err) {
      new Notice(`PDF を置き換えられませんでした（PDF はそのまま残っています）: ${errorMessage(err)}`);
      return null;
    }
  }

  /** Rewrites the links to the PDF in every note to point at the handwriting file. Returns the number of notes changed. */
  async relinkPdf(pdf, tegaki) {
    const width = this.settings.insertWidth > 0 ? `|${this.settings.insertWidth}` : '';
    let changed = 0;
    for (const note of this.notesLinking(pdf)) {
      const link = this.app.metadataCache.fileToLinktext(tegaki, note.path, false);
      const rewrite = (text) => {
        const edits = [];
        const wiki = /(!?)\[\[([^\]\n|#]+)(#[^\]\n|]*)?(\|[^\]\n]*)?\]\]/g;
        for (const m of text.matchAll(wiki)) {
          if (this.app.metadataCache.getFirstLinkpathDest(m[2].trim(), note.path) !== pdf) continue;
          const page = m[3] && /^#page=\d+$/i.test(m[3]) ? m[3] : '';
          let rep;
          if (m[1]) rep = `![[${link}${page}${width}]]`;
          else rep = `[[${link}${page}${m[4] || ''}]]`;
          edits.push({ from: m.index, to: m.index + m[0].length, rep });
        }
        const md = /(!?)\[([^\]\n]*)\]\(<?([^)\n>]+?)>?\)/g;
        for (const m of text.matchAll(md)) {
          let target = m[3].trim();
          if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
          let page = '';
          const hash = target.indexOf('#');
          if (hash >= 0) {
            if (/^#page=\d+$/i.test(target.slice(hash))) page = target.slice(hash);
            target = target.slice(0, hash);
          }
          let dec = target;
          try { dec = decodeURIComponent(target); } catch (e) { /* left as it is */ }
          if (this.app.metadataCache.getFirstLinkpathDest(dec, note.path) !== pdf) continue;
          const rep = m[1] ? `![[${link}${page}${width}]]` : `[${m[2]}](${encodeURI(link)}${page})`;
          edits.push({ from: m.index, to: m.index + m[0].length, rep });
        }
        return edits.sort((a, b) => b.from - a.from);
      };
      // A note open in an editor is changed there, so unsaved typing is not lost.
      let done = false;
      this.app.workspace.iterateAllLeaves((leaf) => {
        const v = leaf.view;
        if (done || !(v instanceof MarkdownView) || !v.file || v.file.path !== note.path || !v.editor) return;
        const edits = rewrite(v.editor.getValue());
        for (const e of edits) v.editor.replaceRange(e.rep, v.editor.offsetToPos(e.from), v.editor.offsetToPos(e.to));
        if (edits.length) changed++;
        done = true;
      });
      if (done) continue;
      let n = 0;
      await this.app.vault.process(note, (text) => {
        const edits = rewrite(text);
        n = edits.length;
        for (const e of edits) text = text.slice(0, e.from) + e.rep + text.slice(e.to);
        return text;
      });
      if (n) changed++;
    }
    return changed;
  }

  /**
   * After the pages of `file` were reordered, makes the links to one of its pages (#page=N) in every
   * note point at the same page again. `moved`: old page number -> new page number.
   */
  async renumberPageLinks(file, moved) {
    let changed = 0;
    const isTarget = (path, note) => this.app.metadataCache.getFirstLinkpathDest(path.trim(), note.path) === file;
    const rewrite = (text, note) => {
      const edits = [];
      const wiki = /(!?\[\[)([^\]\n|#]+)#page=(\d+)([^\]\n]*\]\])/gi;
      for (const m of text.matchAll(wiki)) {
        const to = moved.get(Number(m[3]));
        if (!to || !isTarget(m[2], note)) continue;
        edits.push({ from: m.index, to: m.index + m[0].length, rep: `${m[1]}${m[2]}#page=${to}${m[4]}` });
      }
      const md = /(!?\[[^\]\n]*\]\(<?)([^)\n>#]+)#page=(\d+)(>?\))/gi;
      for (const m of text.matchAll(md)) {
        const to = moved.get(Number(m[3]));
        if (!to || /^[a-z][a-z0-9+.-]*:/i.test(m[2].trim())) continue;
        let dec = m[2];
        try { dec = decodeURIComponent(m[2]); } catch (e) { /* left as it is */ }
        if (!isTarget(dec, note)) continue;
        edits.push({ from: m.index, to: m.index + m[0].length, rep: `${m[1]}${m[2]}#page=${to}${m[4]}` });
      }
      return edits.sort((a, b) => b.from - a.from);
    };
    try {
      for (const note of this.notesLinking(file)) {
        // A note open in an editor is changed there, so unsaved typing is not lost.
        let done = false;
        let n = 0;
        this.app.workspace.iterateAllLeaves((leaf) => {
          const v = leaf.view;
          if (done || !(v instanceof MarkdownView) || !v.file || v.file.path !== note.path || !v.editor) return;
          const edits = rewrite(v.editor.getValue(), note);
          for (const e of edits) v.editor.replaceRange(e.rep, v.editor.offsetToPos(e.from), v.editor.offsetToPos(e.to));
          n = edits.length;
          done = true;
        });
        if (!done) {
          await this.app.vault.process(note, (text) => {
            const edits = rewrite(text, note);
            n = edits.length;
            for (const e of edits) text = text.slice(0, e.from) + e.rep + text.slice(e.to);
            return text;
          });
        }
        if (n) changed++;
      }
    } catch (err) {
      new Notice(`ページへのリンクを書き換えられませんでした: ${errorMessage(err)}`);
    }
    if (changed) new Notice(`${changed} 個のノートのページ番号のリンクを並び替えに合わせました。`);
    return changed;
  }

  /** Exports the handwriting file; if it is open, what is on screen (including unsaved writing) is used. */
  async exportPdfOf(file) {
    let view = null;
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (!view && leaf.view instanceof TegakiView && leaf.view.file && leaf.view.file.path === file.path) view = leaf.view;
    });
    if (view) return view.exportPdf();
    try {
      const doc = parseDoc(await this.app.vault.read(file), this.settings.template);
      return this.exportPdf(file, doc, document);
    } catch (err) {
      new Notice(`PDF を出力できませんでした: ${errorMessage(err)}`);
      return null;
    }
  }

  /** Renders every page and writes `<name>.pdf` beside the handwriting file (another name if that is taken). */
  async exportPdf(file, doc, ownerDoc) {
    const pages = doc.pages.slice();
    if (!pages.length) {
      new Notice('ページがありません。');
      return null;
    }
    const progress = new Notice('PDF を作成しています…', 0);
    try {
      const images = [];
      for (let i = 0; i < pages.length; i++) {
        progress.setMessage(`PDF を作成しています… ${i + 1} / ${pages.length}`);
        const blob = await renderPageBlob(ownerDoc, pages[i], { trim: false, transparent: false, jpeg: true });
        images.push({ bytes: new Uint8Array(await blob.arrayBuffer()), w: blob.pxWidth, h: blob.pxHeight });
      }
      const pdf = buildPdf(images);
      const folder = file.parent && file.parent.path !== '/' ? `${file.parent.path}/` : '';
      let path = normalizePath(`${folder}${file.basename}.pdf`);
      for (let k = 1; this.app.vault.getAbstractFileByPath(path); k++) path = normalizePath(`${folder}${file.basename} ${k}.pdf`);
      const out = await this.app.vault.createBinary(path, pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength));
      progress.hide();
      new Notice(`PDF を保存しました: ${out.path}`);
      await this.app.workspace.getLeaf('tab').openFile(out);
      return out;
    } catch (err) {
      progress.hide();
      new Notice(`PDF を出力できませんでした: ${errorMessage(err)}`);
      return null;
    }
  }

  /** Draws every open handwriting note again (after a setting that changes how pages look). */
  redrawViews() {
    this.app.workspace.iterateAllLeaves((leaf) => {
      const v = leaf.view;
      if (v instanceof TegakiView && v.pages) v.pages.forEach((_, i) => v.renderPage(i));
    });
  }

  /** Lets the user choose a Markdown note, the most recently changed first. */
  pickNote(onChoose) {
    const files = this.app.vault.getMarkdownFiles().sort((a, b) => b.stat.mtime - a.stat.mtime);
    if (!files.length) {
      new Notice('挿入できるノートがありません。');
      return;
    }
    new ListPicker(this.app, '挿入するノートを選択', files.map((f) => ({ label: f.path, value: f })), onChoose).open();
  }

  /** Renders the pages to PNG attachments and writes their links into the note. Returns true on success. */
  /** `rect` (one page only): just that part of the page, in page units. */
  async insertPages(file, doc, indices, note, anchor, ownerDoc, rect) {
    try {
      const s = this.settings;
      const lines = [];
      // A part of a page is not made larger than it is on the page.
      const shown = s.insertWidth > 0 ? (rect ? Math.min(s.insertWidth, Math.round(rect.x1 - rect.x0)) : s.insertWidth) : 0;
      const width = shown > 0 ? `|${shown}` : '';
      if (s.insertMode === 'embed') {
        const link = this.app.metadataCache.fileToLinktext(file, note.path, false);
        if (rect) lines.push(`![[${link}#page=${indices[0] + 1}&rect=${rectText(rect)}${width}]]`);
        else if (indices.length >= doc.pages.length) lines.push(`![[${link}${width}]]`);
        else for (const i of indices) lines.push(`![[${link}#page=${i + 1}${width}]]`);
        indices = [];
      }
      for (const i of indices) {
        const page = doc.pages[i];
        if (!page) continue;
        const blob = await renderPageBlob(ownerDoc, page, { trim: s.insertTrim, transparent: s.insertTransparent, rect });
        const name = `${file.basename}${doc.pages.length > 1 || rect ? `-p${i + 1}` : ''}${rect ? '-選択' : ''}.png`;
        const path = await this.app.fileManager.getAvailablePathForAttachment(name, note.path);
        const image = await this.app.vault.createBinary(path, await blob.arrayBuffer());
        const link = this.app.metadataCache.fileToLinktext(image, note.path);
        lines.push(`![[${link}${width}]]`);
      }
      if (!lines.length) return false;
      const text = `${lines.join('\n')}\n`;
      let editor = null;
      for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
        if (leaf.view && leaf.view.file && leaf.view.file.path === note.path && leaf.view.editor) editor = leaf.view.editor;
      }
      if (editor) {
        const pos = anchor || editor.getCursor();
        const lineText = editor.getLine(pos.line) || '';
        // Start on a line of its own.
        editor.replaceRange(`${pos.ch > 0 && lineText.slice(0, pos.ch).trim() ? '\n' : ''}${text}`, pos);
      } else {
        await this.app.vault.process(note, (data) => `${data}${data && !data.endsWith('\n') ? '\n' : ''}${text}`);
      }
      new Notice(`「${note.basename}」に挿入しました（${lines.length} 枚）。`);
      return true;
    } catch (err) {
      new Notice(`ノートに挿入できませんでした: ${errorMessage(err)}`);
      return false;
    }
  }

  /** Creates a handwriting note beside the Markdown note and opens it; "insert" there puts it back. */
  async drawForNote(editor, view) {
    try {
      const note = view.file;
      if (!note) return;
      const folder = this.newNoteFolder(note);
      await this.ensureFolder(folder);
      const stamp = obsidian.moment().format('YYYY-MM-DD HHmmss');
      const path = normalizePath(`${folder ? `${folder}/` : ''}手書き ${stamp}.${EXT}`);
      const file = await this.app.vault.create(path, serializeDoc({ pages: [newPage(this.settings.template)] }));
      this.pending.set(file.path, { notePath: note.path, anchor: editor.getCursor() });
      await this.app.workspace.getLeaf('split', 'vertical').openFile(file);
      new Notice('描き終わったら、右上のメニュー（…）または画像ボタンから「ノートに挿入」を選んでください。');
    } catch (err) {
      new Notice(`手書きノートを作成できませんでした: ${errorMessage(err)}`);
    }
  }

  /** Chooses an existing handwriting note and pages, and inserts them at the cursor of this note. */
  insertExisting(editor, view) {
    const note = view.file;
    if (!note) return;
    const files = this.app.vault.getFiles().filter((f) => f.extension === EXT).sort((a, b) => b.stat.mtime - a.stat.mtime);
    if (!files.length) {
      new Notice('手書きノートがありません。');
      return;
    }
    const anchor = editor.getCursor();
    new ListPicker(this.app, '挿入する手書きノートを選択', files.map((f) => ({ label: f.path, value: f })), async (file) => {
      try {
        const doc = parseDoc(await this.app.vault.cachedRead(file), this.settings.template);
        const run = (indices) => this.insertPages(file, doc, indices, note, anchor, view.containerEl.ownerDocument);
        if (doc.pages.length === 1) {
          await run([0]);
          return;
        }
        const items = [{ label: `すべてのページ（${doc.pages.length} ページ）`, value: doc.pages.map((p, i) => i) }];
        doc.pages.forEach((p, i) => items.push({ label: `${i + 1} ページ目`, value: [i] }));
        new ListPicker(this.app, '挿入するページを選択', items, run).open();
      } catch (err) {
        new Notice(`手書きノートを読み込めませんでした: ${errorMessage(err)}`);
      }
    }).open();
  }

  /** The folder ('' = the vault's top) a new handwriting note goes in, as the settings say; source: the open file, or null. */
  newNoteFolder(source) {
    const beside = source && source.parent && source.parent.path !== '/' ? source.parent.path : '';
    const mode = this.settings.folderMode;
    if (mode === 'folder') return normalizeFolder(this.settings.folder) || beside;
    if (mode === 'obsidian') {
      try {
        const parent = this.app.fileManager.getNewFileParent(source ? source.path : '');
        return parent && parent.path !== '/' ? parent.path : '';
      } catch (err) {
        return beside;
      }
    }
    return beside;
  }

  /** Creates a folder and the ones above it, if missing. */
  async ensureFolder(folder) {
    if (!folder) return;
    const existing = this.app.vault.getAbstractFileByPath(folder);
    if (existing instanceof TFolder) return;
    if (existing) throw new Error(`「${folder}」はフォルダーではありません`);
    let path = '';
    for (const part of folder.split('/')) {
      path = path ? `${path}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(path)) {
        try {
          await this.app.vault.createFolder(path);
        } catch (err) {
          if (!(this.app.vault.getAbstractFileByPath(path) instanceof TFolder)) throw err; // made meanwhile (sync) is fine
        }
      }
    }
  }

  async createNote(folderPath) {
    try {
      let folder = folderPath;
      if (folder == null) folder = this.newNoteFolder(this.app.workspace.getActiveFile());
      folder = folder === '/' ? '' : folder;
      await this.ensureFolder(folder);
      const stamp = obsidian.moment().format('YYYY-MM-DD HHmmss');
      const path = normalizePath(`${folder ? `${folder}/` : ''}手書き ${stamp}.${EXT}`);
      const file = await this.app.vault.create(path, serializeDoc({ pages: [newPage(this.settings.template)] }));
      await this.app.workspace.getLeaf(true).openFile(file);
    } catch (err) {
      new Notice(`手書きノートを作成できませんでした: ${errorMessage(err)}`);
    }
  }
}

module.exports = TegakiPlugin;
