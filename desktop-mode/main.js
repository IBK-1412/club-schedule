'use strict';

const obsidian = require('obsidian');
const {
  Plugin, ItemView, WorkspaceLeaf, TFile, TFolder, Menu, Modal, Notice,
  PluginSettingTab, Setting, setIcon, debounce,
} = obsidian;

const FOLDER_VIEW = 'desktop-mode-folder-view';
const TASKBAR_HEIGHT = 40;
const MIN_WIDTH = 280;
const MIN_HEIGHT = 160;
const ICON_CELL = 96; // desktop icon (92px) plus the gap between icons
const ICON_PAD = 10;
const RESIZE_DIRS = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

const DEFAULT_SETTINGS = {
  enabled: true,
  openInNewWindow: true,
  desktopFolder: '/',
  wallpaper: '',
  iconPositions: {}, // path -> { c, r }: grid cell of a desktop icon
  quickAccess: null, // pinned folder paths; null until seeded with the top-level folders
  newTabDesktop: true,
  windows: {}, // tab group id -> { x, y, w, h, max, min }
};

// ---------------------------------------------------------------------------
// i18n
// ---------------------------------------------------------------------------

const STRINGS = {
  en: {
    toggle: 'Toggle desktop mode',
    showDesktop: 'Show desktop',
    cascade: 'Cascade windows',
    tile: 'Tile windows',
    exitDesktop: 'Exit desktop mode',
    toggleLeft: 'Toggle left sidebar',
    toggleRight: 'Toggle right sidebar',
    minimize: 'Minimize',
    maximize: 'Maximize',
    restore: 'Restore',
    close: 'Close',
    open: 'Open',
    rename: 'Rename',
    delete: 'Delete',
    cancel: 'Cancel',
    ok: 'OK',
    newNote: 'New note',
    newFolder: 'New folder',
    refresh: 'Refresh',
    autoArrange: 'Auto arrange icons',
    quickAccess: 'Quick access',
    desktop: 'Desktop',
    pin: 'Pin to Quick access',
    unpin: 'Unpin from Quick access',
    openNewWindow: 'Open in new window',
    duplicateTab: 'Duplicate tab',
    duplicateWindow: 'Duplicate in new window',
    duplicateFailed: 'Could not duplicate this tab',
    up: 'Up one level',
    untitled: 'Untitled',
    newFolderName: 'New folder',
    emptyFolder: 'This folder is empty.',
    notFound: 'Folder not found: {0}',
    invalidName: 'A name cannot contain any of these characters: \\ / : * ? " < > |',
    exists: '"{0}" already exists.',
    confirmDelete: 'Move "{0}" to the trash?',
    confirmDeleteMany: 'Move these {0} items to the trash?',
    setEnabled: 'Desktop mode',
    setEnabledDesc: 'Show the main area as a desktop with floating windows.',
    setNewWindow: 'Open every file in its own window',
    setNewWindowDesc: 'Opening a file creates a new window instead of replacing the current one. A file that is already open is brought to the front.',
    setNewTab: 'Show the desktop in new tabs',
    setNewTabDesc: 'A new tab shows the desktop icons instead of the empty "New tab" page. Opening a file from there opens it in that tab.',
    setFolder: 'Desktop folder',
    setFolderDesc: 'Vault folder whose contents are shown as desktop icons. Use / for the vault root.',
    setWallpaper: 'Wallpaper image',
    setWallpaperDesc: 'Path of an image inside the vault (for example Attachments/wallpaper.png). Leave empty for the default background.',
  },
  ja: {
    toggle: 'デスクトップモードの切り替え',
    showDesktop: 'デスクトップを表示',
    cascade: 'ウィンドウを重ねて表示',
    tile: 'ウィンドウを並べて表示',
    exitDesktop: 'デスクトップモードを終了',
    toggleLeft: '左サイドバーの表示/非表示',
    toggleRight: '右サイドバーの表示/非表示',
    minimize: '最小化',
    maximize: '最大化',
    restore: '元に戻す',
    close: '閉じる',
    open: '開く',
    rename: '名前の変更',
    delete: '削除',
    cancel: 'キャンセル',
    ok: 'OK',
    newNote: '新規ノート',
    newFolder: '新しいフォルダー',
    refresh: '最新の情報に更新',
    autoArrange: 'アイコンの自動整列',
    quickAccess: 'クイック アクセス',
    desktop: 'デスクトップ',
    pin: 'クイック アクセスにピン留めする',
    unpin: 'クイック アクセスからピン留めを外す',
    openNewWindow: '新しいウィンドウで開く',
    duplicateTab: 'タブを複製',
    duplicateWindow: '新しいウィンドウに複製',
    duplicateFailed: 'このタブは複製できませんでした',
    up: '上へ',
    untitled: '無題',
    newFolderName: '新しいフォルダー',
    emptyFolder: 'このフォルダーは空です。',
    notFound: 'フォルダーが見つかりません: {0}',
    invalidName: '名前には次の文字は使えません: \\ / : * ? " < > |',
    exists: '「{0}」は既に存在します。',
    confirmDelete: '「{0}」をごみ箱に移動しますか？',
    confirmDeleteMany: 'これら {0} 個の項目をごみ箱に移動しますか？',
    setEnabled: 'デスクトップモード',
    setEnabledDesc: 'メイン領域をデスクトップとして表示し、ファイルをウィンドウで開きます。',
    setNewWindow: 'ファイルごとに個別のウィンドウで開く',
    setNewWindowDesc: 'ファイルを開くと、今のウィンドウを置き換えずに新しいウィンドウを作ります。既に開いているファイルは、そのウィンドウを前面に出します。',
    setNewTab: '新規タブにデスクトップを表示',
    setNewTabDesc: '新規タブを開くと、空の「新規タブ」ページの代わりにデスクトップのアイコンを表示します。そこからファイルを開くと、そのタブで開きます。',
    setFolder: 'デスクトップに表示するフォルダー',
    setFolderDesc: 'このフォルダーの中身がデスクトップのアイコンになります。Vault のルートは / です。',
    setWallpaper: '壁紙の画像',
    setWallpaperDesc: 'Vault 内の画像のパス（例: Attachments/wallpaper.png）。空欄なら既定の背景になります。',
  },
};

function currentLanguage() {
  try {
    if (typeof obsidian.getLanguage === 'function') return obsidian.getLanguage();
    return window.localStorage.getItem('language') || 'en';
  } catch (e) {
    return 'en';
  }
}

const LANG = currentLanguage() === 'ja' ? 'ja' : 'en';

function t(key, ...args) {
  let s = STRINGS[LANG][key] ?? STRINGS.en[key] ?? key;
  args.forEach((a, i) => { s = s.replace(`{${i}}`, String(a)); });
  return s;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'webp', 'avif']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'ogg', 'flac', '3gp']);
const VIDEO_EXT = new Set(['mp4', 'webm', 'ogv', 'mov', 'mkv']);

function parentPath(path) {
  const idx = path.lastIndexOf('/');
  return idx <= 0 ? '/' : path.slice(0, idx);
}

function joinPath(folder, name) {
  return folder === '/' ? name : `${folder}/${name}`;
}

/** Sorts by the name without its extension first, so "Note" comes before "Note 1". */
function compareNames(a, b) {
  const an = a instanceof TFile ? a.basename : a.name;
  const bn = b instanceof TFile ? b.basename : b.name;
  return collator.compare(an, bn) || collator.compare(a.name, b.name);
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function errorMessage(err) {
  return String(err && err.message ? err.message : err);
}

/** Tries each icon name until one renders; icon ids differ between Obsidian versions. */
function safeIcon(el, names) {
  for (const name of [].concat(names)) {
    if (!name) continue;
    setIcon(el, name);
    if (el.firstChild) return;
  }
}

function iconsFor(item) {
  if (item instanceof TFolder) return ['folder'];
  const ext = item.extension.toLowerCase();
  if (ext === 'md' || ext === 'pdf' || ext === 'txt') return ['file-text', 'file'];
  if (ext === 'canvas') return ['layout-dashboard', 'file'];
  if (IMAGE_EXT.has(ext)) return ['image', 'file'];
  if (AUDIO_EXT.has(ext)) return ['file-audio', 'music', 'file'];
  if (VIDEO_EXT.has(ext)) return ['file-video', 'film', 'file'];
  return ['file'];
}

function leafType(leaf) {
  try {
    return leaf.view.getViewType();
  } catch (e) {
    return '';
  }
}

function leafFilePath(leaf) {
  const view = leaf.view;
  if (view && view.file && view.file.path) return view.file.path;
  try {
    const state = leaf.getViewState();
    return state && state.state && typeof state.state.file === 'string' ? state.state.file : null;
  } catch (e) {
    return null;
  }
}

class InputModal extends Modal {
  constructor(app, title, initial, onSubmit) {
    super(app);
    this.title = title;
    this.initial = initial;
    this.onSubmit = onSubmit;
  }

  onOpen() {
    this.titleEl.setText(this.title);
    const input = this.contentEl.createEl('input', { cls: 'dm-modal-input', attr: { type: 'text' } });
    input.value = this.initial;
    const submit = () => {
      const value = input.value.trim();
      this.close();
      if (value) this.onSubmit(value);
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    });
    const buttons = this.contentEl.createDiv({ cls: 'modal-button-container' });
    buttons.createEl('button', { text: t('ok'), cls: 'mod-cta' }).addEventListener('click', submit);
    buttons.createEl('button', { text: t('cancel') }).addEventListener('click', () => this.close());
    input.focus();
    const dot = this.initial.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : this.initial.length);
  }

  onClose() {
    this.contentEl.empty();
  }
}

class ConfirmModal extends Modal {
  constructor(app, message, confirmText, onConfirm) {
    super(app);
    this.message = message;
    this.confirmText = confirmText;
    this.onConfirm = onConfirm;
  }

  onOpen() {
    this.contentEl.createEl('p', { text: this.message });
    const buttons = this.contentEl.createDiv({ cls: 'modal-button-container' });
    const ok = buttons.createEl('button', { text: this.confirmText, cls: 'mod-warning' });
    ok.addEventListener('click', () => { this.close(); this.onConfirm(); });
    buttons.createEl('button', { text: t('cancel') }).addEventListener('click', () => this.close());
    ok.focus();
  }

  onClose() {
    this.contentEl.empty();
  }
}

// ---------------------------------------------------------------------------
// Icon grid: shared by the desktop background and folder windows
// ---------------------------------------------------------------------------

class IconGrid {
  /**
   * opts.getPath(): folder path shown by this grid
   * opts.onOpenFolder(folder): called when a folder icon is opened
   * opts.onOpenFile(file): called when a file icon is opened (default: open in a window)
   * opts.extendMenu(menu): adds items to the background menu
   * opts.free: icons keep the position the user dragged them to (the desktop)
   */
  constructor(plugin, el, opts) {
    this.plugin = plugin;
    this.app = plugin.app;
    this.el = el;
    this.opts = opts;
    this.selected = new Set();
    this.dropEl = null;
    this.layout = new Map(); // path -> { c, r }, free mode only
    this.rows = 1;
    this.grab = null;
    this.pendingPlace = new Set();
    el.addClass('dm-grid');
    el.toggleClass('is-free', !!opts.free);
    el.setAttribute('tabindex', '0');
    this.bind();
  }

  folderPath() {
    return this.opts.getPath();
  }

  render() {
    const el = this.el;
    const folder = this.plugin.getFolder(this.folderPath());
    el.empty();
    if (!folder) {
      el.createDiv({ cls: 'dm-grid-message', text: t('notFound', this.folderPath()) });
      return;
    }
    const items = folder.children.slice().sort((a, b) => {
      const af = a instanceof TFolder;
      const bf = b instanceof TFolder;
      if (af !== bf) return af ? -1 : 1;
      return compareNames(a, b);
    });
    const present = new Set(items.map((i) => i.path));
    for (const p of Array.from(this.selected)) {
      if (!present.has(p)) this.selected.delete(p);
    }
    if (!items.length && this.opts.showEmptyMessage) {
      el.createDiv({ cls: 'dm-grid-message', text: t('emptyFolder') });
      return;
    }
    const layout = this.opts.free ? this.layoutFree(items, folder) : null;
    const frag = document.createDocumentFragment();
    for (const item of items) {
      const isFolder = item instanceof TFolder;
      const icon = createDiv({ cls: 'dm-icon' });
      icon.dataset.path = item.path;
      if (layout) {
        const cell = layout.get(item.path);
        icon.style.left = `${ICON_PAD + cell.c * ICON_CELL}px`;
        icon.style.top = `${ICON_PAD + cell.r * ICON_CELL}px`;
      }
      icon.draggable = true;
      if (isFolder) icon.addClass('is-folder');
      if (this.selected.has(item.path)) icon.addClass('is-selected');
      const img = icon.createDiv({ cls: 'dm-icon-img' });
      if (!isFolder && IMAGE_EXT.has(item.extension.toLowerCase())) {
        img.addClass('is-thumb');
        img.createEl('img', {
          attr: { src: this.app.vault.getResourcePath(item), loading: 'lazy', draggable: 'false' },
        });
      } else {
        safeIcon(img, iconsFor(item));
      }
      const label = item instanceof TFile && item.extension === 'md' ? item.basename : item.name;
      icon.createDiv({ cls: 'dm-icon-label', text: label });
      icon.setAttribute('aria-label', item.name);
      frag.appendChild(icon);
    }
    el.appendChild(frag);
  }

  /**
   * Free mode: every icon owns a grid cell. Saved cells are kept; icons without one (new
   * files) take the first free cell, top to bottom, then left to right.
   */
  layoutFree(items, folder) {
    const saved = this.plugin.settings.iconPositions;
    const height = this.el.clientHeight;
    const rows = height > 0 ? Math.max(1, Math.floor((height - ICON_PAD * 2 + 4) / ICON_CELL)) : 6;
    const present = new Set(items.map((i) => i.path));
    let changed = false;
    for (const path of Object.keys(saved)) {
      if (parentPath(path) !== folder.path || present.has(path) || this.pendingPlace.has(path)) continue;
      delete saved[path];
      changed = true;
    }
    for (const path of Array.from(this.pendingPlace)) {
      if (present.has(path)) this.pendingPlace.delete(path);
    }

    const layout = new Map();
    const taken = new Set();
    for (const item of items) {
      const p = saved[item.path];
      if (!p || !(p.c >= 0) || !(p.r >= 0)) continue;
      // A cell below the visible area (the window got smaller) is kept, but not used for now.
      if (height > 0 && p.r >= rows) continue;
      if (taken.has(`${p.c},${p.r}`)) continue;
      layout.set(item.path, { c: p.c, r: p.r });
      taken.add(`${p.c},${p.r}`);
    }
    let c = 0;
    let r = 0;
    for (const item of items) {
      if (layout.has(item.path)) continue;
      while (taken.has(`${c},${r}`)) {
        r++;
        if (r >= rows) {
          r = 0;
          c++;
        }
      }
      layout.set(item.path, { c, r });
      taken.add(`${c},${r}`);
      if (!saved[item.path]) {
        saved[item.path] = { c, r };
        changed = true;
      }
    }
    if (changed) this.plugin.saveSoon();
    this.layout = layout;
    this.rows = rows;
    return layout;
  }

  /** Grid cell under the pointer, measured from where the dragged icon was grabbed. */
  cellAt(e) {
    const rect = this.el.getBoundingClientRect();
    const dx = this.grab ? this.grab.dx : ICON_CELL / 2;
    const dy = this.grab ? this.grab.dy : ICON_CELL / 2;
    const left = e.clientX - rect.left + this.el.scrollLeft - dx;
    const top = e.clientY - rect.top + this.el.scrollTop - dy;
    return {
      c: Math.max(0, Math.round((left - ICON_PAD) / ICON_CELL)),
      r: clamp(Math.round((top - ICON_PAD) / ICON_CELL), 0, this.rows - 1),
    };
  }

  nearestFree(want, taken) {
    if (!taken.has(`${want.c},${want.r}`)) return want;
    for (let d = 1; d < 200; d++) {
      let best = null;
      for (let c = Math.max(0, want.c - d); c <= want.c + d; c++) {
        for (let r = Math.max(0, want.r - d); r <= Math.min(this.rows - 1, want.r + d); r++) {
          if (Math.max(Math.abs(c - want.c), Math.abs(r - want.r)) !== d || taken.has(`${c},${r}`)) continue;
          const dist = (c - want.c) ** 2 + (r - want.r) ** 2;
          if (!best || dist < best.dist) best = { c, r, dist };
        }
      }
      if (best) return { c: best.c, r: best.r };
    }
    return want;
  }

  /** Puts the dragged icons at `cell`, keeping their arrangement relative to the grabbed one. */
  placeAt(paths, folderPath, cell) {
    const saved = this.plugin.settings.iconPositions;
    const anchorPath = this.grab && paths.includes(this.grab.path) ? this.grab.path : paths[0];
    const anchor = this.layout.get(anchorPath) ?? cell;
    const moving = new Set(paths);
    const taken = new Set();
    for (const [path, pos] of this.layout) {
      if (!moving.has(path)) taken.add(`${pos.c},${pos.r}`);
    }
    // A single icon dropped on another one trades places with it.
    if (paths.length === 1 && this.layout.has(paths[0])) {
      const own = this.layout.get(paths[0]);
      const occupant = Array.from(this.layout.keys())
        .find((path) => path !== paths[0] && this.layout.get(path).c === cell.c && this.layout.get(path).r === cell.r);
      if (occupant) {
        saved[occupant] = { c: own.c, r: own.r };
        saved[paths[0]] = { c: cell.c, r: cell.r };
        this.plugin.saveSoon();
        this.render();
        return;
      }
    }
    for (const path of paths) {
      const from = this.layout.get(path) ?? anchor;
      const want = this.nearestFree({
        c: Math.max(0, cell.c + from.c - anchor.c),
        r: clamp(cell.r + from.r - anchor.r, 0, this.rows - 1),
      }, taken);
      taken.add(`${want.c},${want.r}`);
      if (parentPath(path) === folderPath) {
        saved[path] = want;
      } else {
        // Dragged in from another folder: remember the spot for when the move has happened.
        const dest = joinPath(folderPath, path.split('/').pop());
        saved[dest] = want;
        this.pendingPlace.add(dest);
      }
    }
    this.plugin.saveSoon();
    this.render();
  }

  autoArrange() {
    const folder = this.plugin.getFolder(this.folderPath());
    if (!folder) return;
    const saved = this.plugin.settings.iconPositions;
    for (const path of Object.keys(saved)) {
      if (parentPath(path) === folder.path) delete saved[path];
    }
    this.plugin.saveSoon();
    this.render();
  }

  updateSelection() {
    this.el.querySelectorAll('.dm-icon').forEach((icon) => {
      icon.toggleClass('is-selected', this.selected.has(icon.dataset.path));
    });
  }

  selectedItems() {
    return Array.from(this.selected)
      .map((p) => this.app.vault.getAbstractFileByPath(p))
      .filter(Boolean);
  }

  openItem(path) {
    const item = this.app.vault.getAbstractFileByPath(path);
    if (item instanceof TFolder) this.opts.onOpenFolder(item);
    else if (item instanceof TFile && this.opts.onOpenFile) this.opts.onOpenFile(item);
    else if (item instanceof TFile) this.plugin.openFile(item);
  }

  bind() {
    const el = this.el;
    const iconOf = (e) => (e.target instanceof Element ? e.target.closest('.dm-icon') : null);

    // Range selection: drag on an empty spot to draw a box; every icon it touches is selected
    // (with Ctrl, added to what was already selected), as on the Windows desktop.
    el.addEventListener('pointerdown', (e) => this.startMarquee(e, iconOf(e)));

    el.addEventListener('click', (e) => {
      if (this.marqueeJustEnded) {
        // The click that ends a range selection does not clear it.
        this.marqueeJustEnded = false;
        return;
      }
      const icon = iconOf(e);
      if (!icon) {
        this.selected.clear();
      } else if (e.ctrlKey || e.metaKey) {
        const p = icon.dataset.path;
        if (this.selected.has(p)) this.selected.delete(p);
        else this.selected.add(p);
      } else {
        this.selected.clear();
        this.selected.add(icon.dataset.path);
      }
      this.updateSelection();
    });

    el.addEventListener('dblclick', (e) => {
      const icon = iconOf(e);
      if (icon) this.openItem(icon.dataset.path);
    });

    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const icon = iconOf(e);
      if (!icon) {
        this.selected.clear();
        this.updateSelection();
        this.showBackgroundMenu(e);
        return;
      }
      if (!this.selected.has(icon.dataset.path)) {
        this.selected.clear();
        this.selected.add(icon.dataset.path);
        this.updateSelection();
      }
      this.showItemMenu(e);
    });

    el.addEventListener('keydown', (e) => {
      if (e.target !== el || e.isComposing) return;
      const items = this.selectedItems();
      if (!items.length) return;
      if (e.key === 'Enter') items.forEach((i) => this.openItem(i.path));
      else if (e.key === 'Delete') this.deleteItems(items);
      else if (e.key === 'F2') this.renameItem(items[0]);
      else return;
      e.preventDefault();
    });

    el.addEventListener('dragstart', (e) => {
      const icon = iconOf(e);
      if (!icon) return;
      if (!this.selected.has(icon.dataset.path)) {
        this.selected.clear();
        this.selected.add(icon.dataset.path);
        this.updateSelection();
      }
      const items = this.selectedItems();
      this.plugin.dragPaths = items.map((i) => i.path);
      const iconRect = icon.getBoundingClientRect();
      this.grab = { path: icon.dataset.path, dx: e.clientX - iconRect.left, dy: e.clientY - iconRect.top };
      // Hand the drag to Obsidian too, so icons can be dropped into notes.
      try {
        const dm = this.app.dragManager;
        if (dm && items.length) {
          let data;
          if (items.length > 1) data = dm.dragFiles(e, items);
          else if (items[0] instanceof TFolder) data = dm.dragFolder(e, items[0]);
          else data = dm.dragFile(e, items[0]);
          if (data) dm.onDragStart(e, data);
        }
      } catch (err) {
        console.debug('desktop-mode: drag manager unavailable', err);
      }
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'all';
    });

    el.addEventListener('dragend', () => {
      this.plugin.dragPaths = null;
      this.grab = null;
      this.setDropEl(null);
    });

    el.addEventListener('dragover', (e) => {
      const paths = this.dragPaths();
      const target = paths ? this.dropTarget(e, paths) : null;
      const arranging = !!target && this.canArrange(target, paths);
      if (!target || (!arranging && !paths.some((p) => this.canMove(p, target.path)))) {
        this.setDropEl(null);
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      this.setDropEl(this.opts.free && target.el === this.el ? null : target.el);
    });

    el.addEventListener('dragleave', (e) => {
      if (!(e.relatedTarget instanceof Node) || !el.contains(e.relatedTarget)) this.setDropEl(null);
    });

    el.addEventListener('drop', (e) => {
      const paths = this.dragPaths();
      const target = paths ? this.dropTarget(e, paths) : null;
      this.setDropEl(null);
      this.plugin.dragPaths = null;
      if (!target) return;
      e.preventDefault();
      e.stopPropagation();
      if (this.opts.free && target.el === this.el) this.placeAt(paths, target.path, this.cellAt(e));
      this.grab = null;
      this.moveItems(paths, target.path);
    });
  }

  startMarquee(e, icon) {
    if (icon || e.button !== 0 || e.pointerType === 'touch') return;
    const el = this.el;
    // Not on the scrollbars.
    const box = el.getBoundingClientRect();
    if (e.clientX - box.left > el.clientWidth || e.clientY - box.top > el.clientHeight) return;
    const doc = el.ownerDocument;
    const win = doc.defaultView || window;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const sx0 = el.scrollLeft;
    const sy0 = el.scrollTop;
    const keep = e.ctrlKey || e.metaKey ? new Set(this.selected) : new Set();
    let marquee = null;
    let lastX = x0;
    let lastY = y0;
    const update = () => {
      // The start point stays on the same spot of the grid when it scrolls.
      const ax = x0 - (el.scrollLeft - sx0);
      const ay = y0 - (el.scrollTop - sy0);
      const left = Math.min(ax, lastX);
      const top = Math.min(ay, lastY);
      const right = Math.max(ax, lastX);
      const bottom = Math.max(ay, lastY);
      if (!marquee) {
        if (Math.hypot(lastX - x0, lastY - y0) < 5) return;
        marquee = doc.body.createDiv({ cls: 'dm-marquee' });
        if (doc.activeElement !== el) el.focus({ preventScroll: true });
      }
      marquee.style.left = `${left}px`;
      marquee.style.top = `${top}px`;
      marquee.style.width = `${right - left}px`;
      marquee.style.height = `${bottom - top}px`;
      const next = new Set(keep);
      el.querySelectorAll('.dm-icon').forEach((iconEl) => {
        const r = iconEl.getBoundingClientRect();
        if (r.right >= left && r.left <= right && r.bottom >= top && r.top <= bottom) next.add(iconEl.dataset.path);
      });
      this.selected = next;
      this.updateSelection();
    };
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      lastX = ev.clientX;
      lastY = ev.clientY;
      update();
      if (marquee) ev.preventDefault();
    };
    const onScroll = () => update();
    const end = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      win.removeEventListener('pointermove', move, true);
      win.removeEventListener('pointerup', end, true);
      win.removeEventListener('pointercancel', end, true);
      el.removeEventListener('scroll', onScroll);
      if (marquee) {
        marquee.remove();
        this.marqueeJustEnded = true;
        // If no click follows (the pointer left the grid), the flag must not swallow a later click.
        win.setTimeout(() => { this.marqueeJustEnded = false; }, 0);
      }
    };
    win.addEventListener('pointermove', move, true);
    win.addEventListener('pointerup', end, true);
    win.addEventListener('pointercancel', end, true);
    el.addEventListener('scroll', onScroll);
  }

  dragPaths() {
    if (this.plugin.dragPaths) return this.plugin.dragPaths;
    const d = this.app.dragManager ? this.app.dragManager.draggable : null;
    if (!d) return null;
    if (Array.isArray(d.files)) return d.files.map((f) => f.path);
    if (d.file && d.file.path) return [d.file.path];
    return null;
  }

  dropTarget(e, paths) {
    if (!(e.target instanceof Element)) return null;
    const icon = e.target.closest('.dm-icon.is-folder');
    // A folder that is itself being dragged is not a target: that is a plain reposition.
    if (icon && !paths.includes(icon.dataset.path)) return { el: icon, path: icon.dataset.path };
    const folder = this.plugin.getFolder(this.folderPath());
    return folder ? { el: this.el, path: folder.path } : null;
  }

  /** True when the drop only rearranges icons that already live in this (free) grid. */
  canArrange(target, paths) {
    return !!this.opts.free && target.el === this.el && paths.some((p) => parentPath(p) === target.path);
  }

  setDropEl(el) {
    if (this.dropEl === el) return;
    if (this.dropEl) this.dropEl.removeClass('is-drop-target');
    this.dropEl = el;
    if (el) el.addClass('is-drop-target');
  }

  canMove(src, destFolder) {
    if (src === destFolder) return false;
    if (destFolder.startsWith(src + '/')) return false;
    return parentPath(src) !== destFolder;
  }

  async moveItems(paths, dest) {
    for (const p of paths) {
      if (!this.canMove(p, dest)) continue;
      if (paths.some((o) => o !== p && p.startsWith(o + '/'))) continue;
      const item = this.app.vault.getAbstractFileByPath(p);
      if (!item) continue;
      const newPath = joinPath(dest, item.name);
      if (this.app.vault.getAbstractFileByPath(newPath)) {
        new Notice(t('exists', item.name));
        continue;
      }
      try {
        await this.app.fileManager.renameFile(item, newPath);
      } catch (err) {
        new Notice(errorMessage(err));
      }
    }
  }

  uniquePath(folder, base, ext) {
    let candidate = joinPath(folder, `${base}${ext}`);
    for (let n = 1; this.app.vault.getAbstractFileByPath(candidate); n++) {
      candidate = joinPath(folder, `${base} ${n}${ext}`);
    }
    return candidate;
  }

  async createNote() {
    const folder = this.plugin.getFolder(this.folderPath());
    if (!folder) return;
    try {
      const file = await this.app.vault.create(this.uniquePath(folder.path, t('untitled'), '.md'), '');
      this.plugin.openFile(file);
    } catch (err) {
      new Notice(errorMessage(err));
    }
  }

  createFolder() {
    const folder = this.plugin.getFolder(this.folderPath());
    if (!folder) return;
    new InputModal(this.app, t('newFolder'), t('newFolderName'), async (name) => {
      if (/[\\/:*?"<>|]/.test(name)) {
        new Notice(t('invalidName'));
        return;
      }
      const path = joinPath(folder.path, name);
      if (this.app.vault.getAbstractFileByPath(path)) {
        new Notice(t('exists', name));
        return;
      }
      try {
        await this.app.vault.createFolder(path);
      } catch (err) {
        new Notice(errorMessage(err));
      }
    }).open();
  }

  renameItem(item) {
    const hideExt = item instanceof TFile && item.extension === 'md';
    const initial = hideExt ? item.basename : item.name;
    new InputModal(this.app, t('rename'), initial, async (value) => {
      const name = hideExt ? `${value}.md` : value;
      if (name === item.name) return;
      if (/[\\/:*?"<>|]/.test(name)) {
        new Notice(t('invalidName'));
        return;
      }
      const newPath = joinPath(parentPath(item.path), name);
      const existing = this.app.vault.getAbstractFileByPath(newPath);
      if (existing && existing !== item) {
        new Notice(t('exists', name));
        return;
      }
      try {
        await this.app.fileManager.renameFile(item, newPath);
      } catch (err) {
        new Notice(errorMessage(err));
      }
    }).open();
  }

  deleteItems(items) {
    if (!items.length) return;
    const message = items.length === 1
      ? t('confirmDelete', items[0].name)
      : t('confirmDeleteMany', items.length);
    new ConfirmModal(this.app, message, t('delete'), async () => {
      for (const item of items) {
        try {
          if (typeof this.app.fileManager.trashFile === 'function') await this.app.fileManager.trashFile(item);
          else await this.app.vault.trash(item, true);
        } catch (err) {
          new Notice(errorMessage(err));
        }
      }
    }).open();
  }

  showItemMenu(e) {
    const items = this.selectedItems();
    if (!items.length) return;
    const menu = new Menu();
    if (items.length === 1) {
      const item = items[0];
      menu.addItem((i) => i.setTitle(t('open')).setIcon('folder-open').onClick(() => this.openItem(item.path)));
      menu.addItem((i) => i.setTitle(t('rename')).setIcon('pencil').onClick(() => this.renameItem(item)));
    }
    menu.addItem((i) => i.setTitle(t('delete')).setIcon('trash').onClick(() => this.deleteItems(items)));
    if (items.length === 1 && items[0] instanceof TFolder) {
      const path = items[0].path;
      const pinned = this.plugin.isPinned(path);
      menu.addItem((i) => i.setTitle(t(pinned ? 'unpin' : 'pin')).setIcon(pinned ? 'pin-off' : 'pin')
        .onClick(() => this.plugin.togglePin(path)));
    }
    if (items.length === 1) {
      menu.addSeparator();
      this.app.workspace.trigger('file-menu', menu, items[0], 'file-explorer-context-menu');
    } else {
      this.app.workspace.trigger('files-menu', menu, items, 'file-explorer-context-menu');
    }
    menu.showAtMouseEvent(e);
  }

  showBackgroundMenu(e) {
    const menu = new Menu();
    menu.addItem((i) => i.setTitle(t('newNote')).setIcon('file-plus').onClick(() => this.createNote()));
    menu.addItem((i) => i.setTitle(t('newFolder')).setIcon('folder-plus').onClick(() => this.createFolder()));
    menu.addItem((i) => i.setTitle(t('refresh')).setIcon('refresh-cw').onClick(() => this.render()));
    if (this.opts.free) {
      menu.addItem((i) => i.setTitle(t('autoArrange')).setIcon('layout-grid').onClick(() => this.autoArrange()));
    }
    if (this.opts.extendMenu) this.opts.extendMenu(menu);
    menu.showAtMouseEvent(e);
  }
}

// ---------------------------------------------------------------------------
// Folder window
// ---------------------------------------------------------------------------

class FolderView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.dmPlugin = plugin;
    this.folderPath = '/';
    this.isNewTab = false; // true when this view stands in for Obsidian's empty "New tab" page
    this.iconGrid = null;
    this.pathEl = null;
    this.upButtonEl = null;
    this.quickEl = null;
    this.quickDropEl = null;
    this.sizeObserver = null;
  }

  getViewType() { return FOLDER_VIEW; }
  getIcon() { return 'folder'; }

  onPaneMenu(menu, source) {
    if (super.onPaneMenu) super.onPaneMenu(menu, source);
    if (this.dmPlugin) this.dmPlugin.addDuplicateItems(menu, this.leaf);
  }

  getDisplayText() {
    // May run before the constructor body has set folderPath.
    const path = this.folderPath || '/';
    const desktop = this.dmPlugin ? this.dmPlugin.getFolder(this.dmPlugin.settings.desktopFolder || '/') : null;
    if (desktop && desktop.path === path) return t('desktop');
    return path === '/' ? this.app.vault.getName() : path.split('/').pop();
  }

  getState() {
    return { path: this.folderPath, newTab: this.isNewTab };
  }

  async setState(state, result) {
    if (state) this.isNewTab = !!state.newTab;
    if (state && typeof state.path === 'string') this.showFolder(state.path, true);
    await super.setState(state, result);
  }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass('dm-folder-view');
    const bar = root.createDiv({ cls: 'dm-folder-bar' });
    this.upButtonEl = bar.createDiv({ cls: 'clickable-icon', attr: { 'aria-label': t('up') } });
    safeIcon(this.upButtonEl, ['arrow-up']);
    this.upButtonEl.addEventListener('click', () => {
      if (this.folderPath !== '/') this.showFolder(parentPath(this.folderPath));
    });
    this.pathEl = bar.createDiv({ cls: 'dm-folder-path' });
    const body = root.createDiv({ cls: 'dm-folder-body' });
    this.quickEl = body.createDiv({ cls: 'dm-quick' });
    this.bindQuickAccess();
    const gridEl = body.createDiv({ cls: 'dm-folder-grid' });
    this.iconGrid = new IconGrid(this.dmPlugin, gridEl, {
      getPath: () => this.folderPath,
      onOpenFolder: (folder) => this.showFolder(folder.path),
      // A new-tab page opens the file in its own tab, like Obsidian's empty tab would.
      onOpenFile: (file) => {
        if (!this.isNewTab) return this.dmPlugin.openFile(file);
        return this.leaf.openFile(file, { active: true }).catch((err) => new Notice(errorMessage(err)));
      },
      showEmptyMessage: true,
    });
    // A narrow window has no room for the quick access pane.
    this.sizeObserver = new ResizeObserver((entries) => {
      root.toggleClass('is-narrow', entries[0].contentRect.width < 380);
    });
    this.sizeObserver.observe(root);
    this.renderFolder();
  }

  async onClose() {
    if (this.sizeObserver) this.sizeObserver.disconnect();
    this.sizeObserver = null;
    this.iconGrid = null;
  }

  /** Left pane, like Explorer's quick access: the desktop, the vault and the pinned folders. */
  renderQuickAccess() {
    const el = this.quickEl;
    const plugin = this.dmPlugin;
    const scroll = el.scrollTop;
    el.empty();
    el.createDiv({ cls: 'dm-quick-title', text: t('quickAccess') });
    const shown = new Set();
    const add = (folder, label, icons, pinned) => {
      if (shown.has(folder.path)) return;
      shown.add(folder.path);
      const item = el.createDiv({ cls: 'dm-quick-item', attr: { 'aria-label': folder.isRoot() ? label : folder.path } });
      item.dataset.path = folder.path;
      item.toggleClass('is-current', folder.path === this.folderPath);
      const icon = item.createSpan({ cls: 'dm-quick-icon' });
      icon.toggleClass('is-folder', pinned);
      safeIcon(icon, icons);
      item.createSpan({ cls: 'dm-quick-label', text: label });
      if (pinned) {
        item.dataset.pinned = 'true';
        safeIcon(item.createSpan({ cls: 'dm-quick-pin' }), ['pin']);
      }
    };
    const desktop = plugin.getFolder(plugin.settings.desktopFolder || '/');
    if (desktop) add(desktop, t('desktop'), ['monitor', 'folder'], false);
    add(this.app.vault.getRoot(), this.app.vault.getName(), ['vault', 'home', 'folder'], false);
    for (const path of plugin.quickAccess()) {
      const folder = plugin.getFolder(path);
      if (folder) add(folder, folder.name, ['folder'], true);
    }
    el.scrollTop = scroll;
  }

  bindQuickAccess() {
    const el = this.quickEl;
    const plugin = this.dmPlugin;
    const itemOf = (e) => (e.target instanceof Element ? e.target.closest('.dm-quick-item') : null);
    const setDrop = (item) => {
      if (this.quickDropEl === item) return;
      if (this.quickDropEl) this.quickDropEl.removeClass('is-drop-target');
      this.quickDropEl = item;
      if (item) item.addClass('is-drop-target');
    };
    // Files can be dropped on an entry to move them into that folder.
    const droppable = (e) => {
      const item = itemOf(e);
      const paths = item && this.iconGrid ? this.iconGrid.dragPaths() : null;
      if (!paths || !paths.some((p) => this.iconGrid.canMove(p, item.dataset.path))) return null;
      return { item, paths };
    };

    el.addEventListener('click', (e) => {
      const item = itemOf(e);
      if (item) this.showFolder(item.dataset.path);
    });
    el.addEventListener('contextmenu', (e) => {
      const item = itemOf(e);
      if (!item) return;
      e.preventDefault();
      e.stopPropagation();
      const path = item.dataset.path;
      const menu = new Menu();
      menu.addItem((i) => i.setTitle(t('open')).setIcon('folder-open').onClick(() => this.showFolder(path)));
      menu.addItem((i) => i.setTitle(t('openNewWindow')).setIcon('app-window').onClick(() => {
        const folder = plugin.getFolder(path);
        if (folder) plugin.openFolderWindow(folder, true);
      }));
      if (item.dataset.pinned) {
        menu.addSeparator();
        menu.addItem((i) => i.setTitle(t('unpin')).setIcon('pin-off').onClick(() => plugin.togglePin(path)));
      }
      menu.showAtMouseEvent(e);
    });
    el.addEventListener('dragover', (e) => {
      const hit = droppable(e);
      setDrop(hit ? hit.item : null);
      if (!hit) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    });
    el.addEventListener('dragleave', (e) => {
      if (!(e.relatedTarget instanceof Node) || !el.contains(e.relatedTarget)) setDrop(null);
    });
    el.addEventListener('drop', (e) => {
      const hit = droppable(e);
      setDrop(null);
      if (!hit) return;
      e.preventDefault();
      e.stopPropagation();
      plugin.dragPaths = null;
      this.iconGrid.moveItems(hit.paths, hit.item.dataset.path);
    });
  }

  showFolder(path, fromState) {
    const folder = this.dmPlugin.getFolder(path);
    this.folderPath = folder ? folder.path : '/';
    if (this.iconGrid) this.iconGrid.selected.clear();
    this.renderFolder();
    if (!fromState) {
      if (typeof this.leaf.updateHeader === 'function') this.leaf.updateHeader();
      this.app.workspace.requestSaveLayout();
      this.dmPlugin.scheduleRefresh();
    }
  }

  renderFolder() {
    if (!this.iconGrid) return;
    // The folder may have been renamed or deleted: fall back to the nearest parent.
    let p = this.folderPath;
    while (p !== '/' && !this.dmPlugin.getFolder(p)) p = parentPath(p);
    this.folderPath = p;
    const vaultName = this.app.vault.getName();
    this.pathEl.setText(p === '/' ? vaultName : `${vaultName} › ${p.split('/').join(' › ')}`);
    this.upButtonEl.toggleClass('is-disabled', p === '/');
    if (this.titleEl) this.titleEl.setText(this.getDisplayText());
    this.renderQuickAccess();
    this.iconGrid.render();
  }
}

// ---------------------------------------------------------------------------
// Settings tab
// ---------------------------------------------------------------------------

class DesktopSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();

    new Setting(containerEl).setName(t('setEnabled')).setDesc(t('setEnabledDesc'))
      .addToggle((tg) => tg.setValue(s.enabled).onChange((value) => this.plugin.setEnabled(value)));

    new Setting(containerEl).setName(t('setNewWindow')).setDesc(t('setNewWindowDesc'))
      .addToggle((tg) => tg.setValue(s.openInNewWindow).onChange(async (value) => {
        s.openInNewWindow = value;
        await this.plugin.saveSettings();
      }));

    new Setting(containerEl).setName(t('setNewTab')).setDesc(t('setNewTabDesc'))
      .addToggle((tg) => tg.setValue(s.newTabDesktop).onChange(async (value) => {
        s.newTabDesktop = value;
        await this.plugin.saveSettings();
        this.plugin.scheduleRefresh();
      }));

    new Setting(containerEl).setName(t('setFolder')).setDesc(t('setFolderDesc'))
      .addText((tx) => tx.setPlaceholder('/').setValue(s.desktopFolder).onChange(async (value) => {
        s.desktopFolder = value.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || '/';
        await this.plugin.saveSettings();
        this.plugin.renderDesktop();
      }));

    new Setting(containerEl).setName(t('setWallpaper')).setDesc(t('setWallpaperDesc'))
      .addText((tx) => tx.setPlaceholder('Attachments/wallpaper.png').setValue(s.wallpaper).onChange(async (value) => {
        s.wallpaper = value.trim().replace(/\\/g, '/').replace(/^\/+/, '');
        await this.plugin.saveSettings();
        this.plugin.applyWallpaper();
      }));
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

class DesktopModePlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    if (!this.settings.windows || typeof this.settings.windows !== 'object') this.settings.windows = {};
    if (!this.settings.iconPositions || typeof this.settings.iconPositions !== 'object') this.settings.iconPositions = {};

    this.active = false;
    this.zOrder = new Map(); // tab group id -> stacking order
    this.openOrder = new Map(); // tab group id -> order it became a window (taskbar order)
    this.openCounter = 0;
    this.zCounter = 1;
    this.groupByEl = new WeakMap();
    this.focusedId = null;
    this.dragPaths = null;
    this.redirect = null;
    this.shownPlaceholder = null;
    this.pendingNewTabs = new WeakSet();
    this.duplicating = false;
    this.duplicateMenus = new WeakSet();
    this.desktopEl = null;
    this.taskbarEl = null;
    this.desktopGrid = null;
    this.abort = null;
    this.refreshQueued = false;
    this.saveSoon = debounce(() => this.saveData(this.settings), 500, true);
    this.refreshGridsSoon = debounce(() => this.refreshGrids(), 150, true);
    this.renderDesktopSoon = debounce(() => this.renderDesktop(), 200, true);

    this.registerView(FOLDER_VIEW, (leaf) => new FolderView(leaf, this));
    this.addRibbonIcon('monitor', t('toggle'), () => this.setEnabled(!this.settings.enabled));

    this.addCommand({ id: 'toggle', name: t('toggle'), callback: () => this.setEnabled(!this.settings.enabled) });
    this.addCommand({
      id: 'show-desktop',
      name: t('showDesktop'),
      checkCallback: (checking) => {
        if (!this.active) return false;
        if (!checking) this.showDesktop();
        return true;
      },
    });
    this.addCommand({
      id: 'cascade',
      name: t('cascade'),
      checkCallback: (checking) => {
        if (!this.active) return false;
        if (!checking) this.cascade();
        return true;
      },
    });
    this.addCommand({
      id: 'tile',
      name: t('tile'),
      checkCallback: (checking) => {
        if (!this.active) return false;
        if (!checking) this.tile();
        return true;
      },
    });

    this.addCommand({
      id: 'duplicate-tab',
      name: t('duplicateTab'),
      checkCallback: (checking) => {
        const leaf = this.app.workspace.activeLeaf;
        if (!this.canDuplicate(leaf)) return false;
        if (!checking) this.duplicateLeaf(leaf, 'tab');
        return true;
      },
    });
    this.addCommand({
      id: 'duplicate-tab-window',
      name: t('duplicateWindow'),
      checkCallback: (checking) => {
        const leaf = this.app.workspace.activeLeaf;
        if (!this.canDuplicate(leaf)) return false;
        if (!checking) this.duplicateLeaf(leaf, 'window');
        return true;
      },
    });

    this.addSettingTab(new DesktopSettingTab(this.app, this));
    this.patchWorkspace();

    const { workspace, vault } = this.app;
    this.registerEvent(workspace.on('layout-change', () => this.scheduleRefresh()));
    // Tab right-click menu and the "more options" menu of file views.
    this.registerEvent(workspace.on('file-menu', (menu, file, source, leaf) => {
      if (leaf && (source === 'tab-header' || source === 'more-options')) this.addDuplicateItems(menu, leaf);
    }));
    // Other (non-file) views, on Obsidian versions that have this event.
    this.registerEvent(workspace.on('leaf-menu', (menu, leaf) => {
      if (leaf) this.addDuplicateItems(menu, leaf);
    }));
    this.registerEvent(workspace.on('active-leaf-change', (leaf) => this.onActiveLeafChange(leaf)));
    this.registerEvent(workspace.on('file-open', () => this.scheduleRefresh()));
    this.registerEvent(workspace.on('resize', () => {
      this.scheduleRefresh();
      this.renderDesktopSoon();
    }));
    this.registerEvent(vault.on('create', () => this.refreshGridsSoon()));
    this.registerEvent(vault.on('delete', (file) => {
      this.onVaultDelete(file);
      this.refreshGridsSoon();
    }));
    this.registerEvent(vault.on('rename', (file, oldPath) => {
      this.onVaultRename(file, oldPath);
      this.refreshGridsSoon();
      this.scheduleRefresh();
    }));

    workspace.onLayoutReady(() => {
      if (this.settings.enabled) this.enable();
    });
  }

  onunload() {
    this.disable();
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async setEnabled(value) {
    this.settings.enabled = value;
    await this.saveSettings();
    if (value) this.enable();
    else this.disable();
  }

  /** Keeps icon positions (and the desktop folder setting) attached to renamed items. */
  onVaultRename(file, oldPath) {
    const fix = (p) => {
      if (p === oldPath) return file.path;
      if (p.startsWith(oldPath + '/')) return file.path + p.slice(oldPath.length);
      return null;
    };
    const saved = this.settings.iconPositions;
    let changed = false;
    for (const path of Object.keys(saved)) {
      const next = fix(path);
      if (!next) continue;
      // An icon moved to another folder gets a fresh spot there unless one was chosen by dropping it.
      if (parentPath(next) === parentPath(path) && !saved[next]) saved[next] = saved[path];
      delete saved[path];
      changed = true;
    }
    const folder = fix(this.settings.desktopFolder);
    if (folder) {
      this.settings.desktopFolder = folder;
      changed = true;
    }
    if (Array.isArray(this.settings.quickAccess)) {
      this.settings.quickAccess = this.settings.quickAccess.map((p) => {
        const next = fix(p);
        if (next) changed = true;
        return next ?? p;
      });
    }
    if (changed) this.saveSoon();
  }

  // ---- quick access -------------------------------------------------------

  /** Pinned folders shown in folder windows; starts out as the vault's top-level folders. */
  quickAccess() {
    const s = this.settings;
    if (Array.isArray(s.quickAccess)) return s.quickAccess;
    if (!this.app.workspace.layoutReady) return [];
    s.quickAccess = this.app.vault.getRoot().children
      .filter((c) => c instanceof TFolder)
      .sort(compareNames)
      .map((f) => f.path);
    this.saveSoon();
    return s.quickAccess;
  }

  isPinned(path) {
    return this.quickAccess().includes(path);
  }

  togglePin(path) {
    const list = this.quickAccess();
    const index = list.indexOf(path);
    if (index >= 0) list.splice(index, 1);
    else list.push(path);
    this.settings.quickAccess = list;
    this.saveSoon();
    this.refreshGrids();
  }

  onVaultDelete(file) {
    const list = this.settings.quickAccess;
    if (!Array.isArray(list)) return;
    const kept = list.filter((p) => p !== file.path && !p.startsWith(file.path + '/'));
    if (kept.length !== list.length) {
      this.settings.quickAccess = kept;
      this.saveSoon();
    }
  }

  // ---- lookups ------------------------------------------------------------

  getFolder(path) {
    if (!path || path === '/') return this.app.vault.getRoot();
    const f = this.app.vault.getAbstractFileByPath(path);
    return f instanceof TFolder ? f : null;
  }

  rootEl() {
    return this.app.workspace.rootSplit.containerEl;
  }

  inRoot(leaf) {
    return !!leaf && !!leaf.parent && leaf.getRoot() === this.app.workspace.rootSplit;
  }

  /** Tab groups of the main area; each one is shown as a window. */
  getGroups() {
    const groups = [];
    this.app.workspace.iterateRootLeaves((leaf) => {
      const group = leaf.parent;
      if (group && group.containerEl && !groups.includes(group)) groups.push(group);
    });
    return groups;
  }

  groupLeaves(group) {
    return Array.isArray(group.children) ? group.children : [];
  }

  currentLeaf(group) {
    const leaves = this.groupLeaves(group);
    return leaves[group.currentTab] ?? leaves[0] ?? null;
  }

  /** A group that only holds Obsidian's empty "new tab" is a placeholder, not a window. */
  isPlaceholder(group) {
    const leaves = this.groupLeaves(group);
    return leaves.length === 1 && leafType(leaves[0]) === 'empty' && leaves[0] !== this.shownPlaceholder;
  }

  getWindows() {
    return this.getGroups().filter((g) => !this.isPlaceholder(g));
  }

  // ---- enabling -----------------------------------------------------------

  enable() {
    if (this.active) return;
    this.active = true;
    const root = this.rootEl();
    document.body.addClass('dm-active');
    root.addClass('dm-root');

    this.desktopEl = createDiv({ cls: 'dm-desktop' });
    this.desktopGrid = new IconGrid(this, this.desktopEl, {
      getPath: () => this.settings.desktopFolder || '/',
      onOpenFolder: (folder) => this.openFolderWindow(folder),
      free: true,
      extendMenu: (menu) => {
        menu.addSeparator();
        menu.addItem((i) => i.setTitle(t('cascade')).setIcon('layers').onClick(() => this.cascade()));
        menu.addItem((i) => i.setTitle(t('tile')).setIcon('layout-grid').onClick(() => this.tile()));
        menu.addItem((i) => i.setTitle(t('showDesktop')).setIcon('monitor').onClick(() => this.showDesktop()));
        menu.addSeparator();
        menu.addItem((i) => i.setTitle(t('exitDesktop')).setIcon('log-out').onClick(() => this.setEnabled(false)));
      },
    });
    this.taskbarEl = createDiv({ cls: 'dm-taskbar' });
    root.appendChild(this.desktopEl);
    root.appendChild(this.taskbarEl);

    this.abort = new AbortController();
    const signal = this.abort.signal;
    root.addEventListener('pointerdown', (e) => this.onPointerDown(e), { capture: true, signal });
    root.addEventListener('dragstart', (e) => this.onNativeDragStart(e), { capture: true, signal });
    root.addEventListener('dblclick', (e) => this.onDoubleClick(e), { signal });
    root.addEventListener('click', (e) => this.onControlClick(e), { signal });

    this.applyWallpaper();
    this.renderDesktop();
    this.refresh();
    const active = this.app.workspace.getMostRecentLeaf(this.app.workspace.rootSplit);
    if (active && this.inRoot(active) && !this.isPlaceholder(active.parent)) this.bringToFront(active.parent);
    this.renderTaskbar();
  }

  disable() {
    if (!this.active) return;
    this.active = false;
    if (this.abort) this.abort.abort();
    this.abort = null;
    const root = this.rootEl();
    document.body.removeClass('dm-active', 'dm-dragging');
    root.removeClass('dm-root');
    if (this.desktopEl) this.desktopEl.remove();
    if (this.taskbarEl) this.taskbarEl.remove();
    this.desktopEl = null;
    this.taskbarEl = null;
    this.desktopGrid = null;

    const groups = this.getGroups();
    for (const group of groups) {
      const el = group.containerEl;
      el.removeClass('dm-window', 'dm-maximized', 'dm-minimized', 'dm-focused', 'dm-placeholder');
      for (const prop of ['left', 'top', 'width', 'height', 'zIndex']) el.style[prop] = '';
      el.style.removeProperty('--dm-pad-right');
      el.querySelectorAll(':scope > .dm-resize, :scope > .workspace-tab-header-container > .dm-controls')
        .forEach((n) => n.remove());
    }
    // The hidden placeholder would show up as an empty pane in the normal layout.
    if (groups.length > 1) {
      groups.filter((g) => this.isPlaceholder(g)).forEach((g) => this.groupLeaves(g)[0].detach());
    }
    this.requestResize();
  }

  applyWallpaper() {
    if (!this.desktopEl) return;
    const file = this.settings.wallpaper ? this.app.vault.getAbstractFileByPath(this.settings.wallpaper) : null;
    if (file instanceof TFile) {
      this.desktopEl.style.backgroundImage = `url("${this.app.vault.getResourcePath(file)}")`;
      this.desktopEl.addClass('has-wallpaper');
    } else {
      this.desktopEl.style.backgroundImage = '';
      this.desktopEl.removeClass('has-wallpaper');
    }
  }

  renderDesktop() {
    if (this.desktopGrid) this.desktopGrid.render();
  }

  refreshGrids() {
    this.renderDesktop();
    for (const leaf of this.app.workspace.getLeavesOfType(FOLDER_VIEW)) {
      if (leaf.view instanceof FolderView) leaf.view.renderFolder();
    }
  }

  requestResize() {
    const ws = this.app.workspace;
    if (typeof ws.requestResize === 'function') ws.requestResize();
    else ws.trigger('resize');
  }

  // ---- window layout ------------------------------------------------------

  scheduleRefresh() {
    if (!this.active || this.refreshQueued) return;
    this.refreshQueued = true;
    window.requestAnimationFrame(() => {
      this.refreshQueued = false;
      this.refresh();
    });
  }

  refresh() {
    if (!this.active) return;
    const root = this.rootEl();
    if (!root.hasClass('dm-root')) root.addClass('dm-root');
    if (this.desktopEl.parentElement !== root) root.appendChild(this.desktopEl);
    if (this.taskbarEl.parentElement !== root) root.appendChild(this.taskbarEl);

    const groups = this.getGroups();
    const live = new Set();
    for (const group of groups) {
      live.add(group.id);
      this.queueNewTabPages(group);
      this.decorate(group);
      this.applyGeometry(group);
    }
    const geo = this.settings.windows;
    let pruned = false;
    for (const id of Object.keys(geo)) {
      if (!live.has(id)) {
        delete geo[id];
        this.zOrder.delete(id);
        pruned = true;
      }
    }
    if (pruned) this.saveSoon();
    if (!live.has(this.focusedId)) this.refocus();
    this.renderTaskbar();
  }

  /** Picks the window to highlight after the focused one went away. */
  refocus() {
    this.focusedId = null;
    const visible = this.getWindows().filter((w) => !this.geometry(w).min);
    const active = this.app.workspace.activeLeaf;
    const next = visible.find((w) => active && active.parent === w)
      ?? visible.sort((a, b) => (this.zOrder.get(b.id) ?? 0) - (this.zOrder.get(a.id) ?? 0))[0];
    if (next) this.bringToFront(next);
  }

  /** How far the window's title bar reaches under Obsidian's own window buttons (frameless style). */
  frameOverlap(el) {
    const buttons = document.querySelector('.titlebar-button-container.mod-right');
    if (!buttons) return 0;
    const b = buttons.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (!b.width || !r.width || r.top >= b.bottom || r.right <= b.left || r.left >= b.right) return 0;
    return Math.ceil(r.right - b.left);
  }

  /**
   * Empty "New tab" pages inside a window get the desktop's icons instead. The short wait
   * lets whoever created the tab fill it first (most new tabs receive a file right away).
   */
  queueNewTabPages(group) {
    if (!this.settings.newTabDesktop || this.isPlaceholder(group)) return;
    for (const leaf of this.groupLeaves(group)) {
      if (leafType(leaf) !== 'empty' || this.pendingNewTabs.has(leaf)) continue;
      this.pendingNewTabs.add(leaf);
      window.setTimeout(() => {
        this.pendingNewTabs.delete(leaf);
        this.showDesktopIn(leaf, false);
      }, 150);
    }
  }

  /** Turns an empty tab into a folder view of the desktop folder. */
  async showDesktopIn(leaf, evenIfAlone) {
    if (!this.active || !this.settings.newTabDesktop) return;
    if (!leaf.parent || !this.inRoot(leaf) || leafType(leaf) !== 'empty') return;
    // A lone empty tab is the hidden placeholder, not something the user opened.
    if (!evenIfAlone && this.groupLeaves(leaf.parent).length < 2) return;
    const active = this.app.workspace.activeLeaf === leaf;
    await leaf.setViewState({
      type: FOLDER_VIEW,
      state: { path: this.settings.desktopFolder || '/', newTab: true },
      active,
    });
    this.scheduleRefresh();
  }

  defaultGeometry() {
    const rect = this.rootEl().getBoundingClientRect();
    const areaW = rect.width || 1000;
    const areaH = (rect.height || 700) - TASKBAR_HEIGHT;
    const n = Object.keys(this.settings.windows).length % 8;
    const w = Math.round(clamp(areaW * 0.62, MIN_WIDTH, 900));
    const h = Math.round(clamp(areaH * 0.72, MIN_HEIGHT, 680));
    return { x: 110 + n * 28, y: 16 + n * 28, w, h, max: false, min: false };
  }

  geometry(group) {
    const geo = this.settings.windows;
    if (!geo[group.id]) {
      geo[group.id] = this.defaultGeometry();
      this.saveSoon();
    }
    return geo[group.id];
  }

  decorate(group) {
    const el = group.containerEl;
    this.groupByEl.set(el, group);
    el.addClass('dm-window');
    el.toggleClass('dm-placeholder', this.isPlaceholder(group));
    const header = el.querySelector(':scope > .workspace-tab-header-container');
    if (header && !header.querySelector(':scope > .dm-controls')) {
      const controls = header.createDiv({ cls: 'dm-controls' });
      const button = (action, icons, label) => {
        const b = controls.createDiv({ cls: ['dm-control', `dm-control-${action}`], attr: { 'aria-label': label } });
        b.dataset.action = action;
        safeIcon(b, icons);
      };
      button('minimize', ['minus'], t('minimize'));
      button('maximize', ['square', 'maximize'], t('maximize'));
      button('close', ['x'], t('close'));
    }
    if (!el.querySelector(':scope > .dm-resize')) {
      for (const dir of RESIZE_DIRS) {
        el.createDiv({ cls: ['dm-resize', `dm-resize-${dir}`] }).dataset.dir = dir;
      }
    }
    if (!this.zOrder.has(group.id)) this.zOrder.set(group.id, ++this.zCounter);
    if (!this.openOrder.has(group.id)) this.openOrder.set(group.id, ++this.openCounter);
  }

  applyGeometry(group) {
    const el = group.containerEl;
    const g = this.geometry(group);
    const rect = this.rootEl().getBoundingClientRect();
    let { x, y } = g;
    if (rect.width > 0 && rect.height > 0) {
      x = clamp(x, 80 - g.w, rect.width - 80);
      y = clamp(y, 0, Math.max(0, rect.height - TASKBAR_HEIGHT - 36));
    }
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.style.width = `${g.w}px`;
    el.style.height = `${g.h}px`;
    el.style.zIndex = String(this.zOrder.get(group.id) ?? 1);
    el.toggleClass('dm-maximized', !!g.max);
    el.toggleClass('dm-minimized', !!g.min);
    el.toggleClass('dm-focused', group.id === this.focusedId);
    el.style.setProperty('--dm-pad-right', g.min ? '0px' : `${this.frameOverlap(el)}px`);
  }

  bringToFront(group) {
    this.zOrder.set(group.id, ++this.zCounter);
    this.focusedId = group.id;
    for (const other of this.getGroups()) {
      other.containerEl.toggleClass('dm-focused', other === group);
    }
    group.containerEl.style.zIndex = String(this.zCounter);
  }

  activate(group) {
    const g = this.geometry(group);
    if (g.min) {
      g.min = false;
      this.saveSoon();
    }
    this.applyGeometry(group);
    this.bringToFront(group);
    const leaf = this.currentLeaf(group);
    if (leaf) this.app.workspace.setActiveLeaf(leaf, { focus: true });
    this.renderTaskbar();
    this.requestResize();
  }

  minimize(group) {
    this.geometry(group).min = true;
    this.saveSoon();
    this.applyGeometry(group);
    if (this.focusedId === group.id) {
      this.focusedId = null;
      const next = this.getWindows()
        .filter((w) => !this.geometry(w).min)
        .sort((a, b) => (this.zOrder.get(b.id) ?? 0) - (this.zOrder.get(a.id) ?? 0))[0];
      if (next) this.activate(next);
      else group.containerEl.removeClass('dm-focused');
    }
    this.renderTaskbar();
  }

  toggleMaximize(group) {
    const g = this.geometry(group);
    g.max = !g.max;
    this.saveSoon();
    this.applyGeometry(group);
    this.requestResize();
  }

  closeGroup(group) {
    for (const leaf of this.groupLeaves(group).slice()) leaf.detach();
  }

  showDesktop() {
    const windows = this.getWindows();
    const anyVisible = windows.some((w) => !this.geometry(w).min);
    for (const w of windows) {
      this.geometry(w).min = anyVisible;
      this.applyGeometry(w);
    }
    if (anyVisible) this.focusedId = null;
    this.saveSoon();
    this.refresh();
    if (!anyVisible) this.requestResize();
  }

  cascade() {
    const windows = this.getWindows().sort((a, b) => (this.zOrder.get(a.id) ?? 0) - (this.zOrder.get(b.id) ?? 0));
    const base = this.defaultGeometry();
    windows.forEach((w, i) => {
      Object.assign(this.geometry(w), {
        x: 110 + (i % 8) * 28, y: 16 + (i % 8) * 28, w: base.w, h: base.h, max: false, min: false,
      });
    });
    this.saveSoon();
    this.refresh();
    this.requestResize();
  }

  tile() {
    const windows = this.getWindows();
    if (!windows.length) return;
    const rect = this.rootEl().getBoundingClientRect();
    const areaW = rect.width;
    const areaH = rect.height - TASKBAR_HEIGHT;
    const cols = Math.ceil(Math.sqrt(windows.length));
    const rows = Math.ceil(windows.length / cols);
    windows.forEach((w, i) => {
      Object.assign(this.geometry(w), {
        x: Math.round((i % cols) * areaW / cols),
        y: Math.round(Math.floor(i / cols) * areaH / rows),
        w: Math.round(areaW / cols),
        h: Math.round(areaH / rows),
        max: false,
        min: false,
      });
    });
    this.saveSoon();
    this.refresh();
    this.requestResize();
  }

  // ---- taskbar ------------------------------------------------------------

  renderTaskbar() {
    const bar = this.taskbarEl;
    if (!bar) return;
    bar.empty();
    const ws = this.app.workspace;
    const tool = (icons, label, onClick) => {
      const b = bar.createDiv({ cls: 'dm-taskbar-tool', attr: { 'aria-label': label } });
      safeIcon(b, icons);
      b.addEventListener('click', onClick);
    };
    tool(['panel-left', 'sidebar-left', 'sidebar'], t('toggleLeft'), () => ws.leftSplit.toggle());
    tool(['panel-right', 'sidebar-right', 'sidebar'], t('toggleRight'), () => ws.rightSplit.toggle());
    tool(['monitor', 'layout-grid'], t('showDesktop'), () => this.showDesktop());
    bar.createDiv({ cls: 'dm-taskbar-sep' });

    // Obsidian's status bar floats over the bottom-right corner: keep the buttons clear of it.
    const status = document.querySelector('.status-bar');
    const rootRect = this.rootEl().getBoundingClientRect();
    const statusRect = status ? status.getBoundingClientRect() : null;
    const covered = statusRect && statusRect.width > 0 && statusRect.left < rootRect.right
      && statusRect.right > rootRect.left && statusRect.bottom > rootRect.bottom - TASKBAR_HEIGHT;
    bar.style.paddingRight = covered ? `${Math.ceil(rootRect.right - statusRect.left) + 8}px` : '';

    const list = bar.createDiv({ cls: 'dm-taskbar-windows' });
    const byAge = (a, b) => (this.openOrder.get(a.id) ?? 0) - (this.openOrder.get(b.id) ?? 0);
    for (const group of this.getWindows().sort(byAge)) {
      const leaf = this.currentLeaf(group);
      if (!leaf) continue;
      const g = this.geometry(group);
      const item = list.createDiv({ cls: 'dm-taskbar-item' });
      item.toggleClass('is-active', group.id === this.focusedId && !g.min);
      item.toggleClass('is-minimized', !!g.min);
      let iconName = 'file';
      let title = '';
      try {
        iconName = leaf.getIcon() || 'file';
        title = leaf.getDisplayText();
      } catch (e) { /* view not ready */ }
      safeIcon(item.createSpan({ cls: 'dm-taskbar-icon' }), [iconName, 'file']);
      item.createSpan({ cls: 'dm-taskbar-title', text: title });
      item.setAttribute('aria-label', title);
      item.addEventListener('click', () => {
        if (g.min || group.id !== this.focusedId) this.activate(group);
        else this.minimize(group);
      });
      item.addEventListener('auxclick', (e) => {
        if (e.button === 1) this.closeGroup(group);
      });
      item.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const menu = new Menu();
        menu.addItem((i) => i.setTitle(t('restore')).setIcon('app-window').onClick(() => {
          g.max = false;
          this.activate(group);
        }));
        menu.addItem((i) => i.setTitle(t('maximize')).setIcon('square').onClick(() => {
          g.max = true;
          this.activate(group);
        }));
        menu.addItem((i) => i.setTitle(t('minimize')).setIcon('minus').onClick(() => this.minimize(group)));
        menu.addSeparator();
        if (this.canDuplicate(leaf)) {
          menu.addItem((i) => i.setTitle(t('duplicateWindow')).setIcon('copy').onClick(() => this.duplicateLeaf(leaf, 'window')));
          menu.addSeparator();
        }
        menu.addItem((i) => i.setTitle(t('close')).setIcon('x').onClick(() => this.closeGroup(group)));
        menu.showAtMouseEvent(e);
      });
    }
  }

  // ---- pointer handling ---------------------------------------------------

  windowAt(target) {
    if (!(target instanceof Element)) return null;
    const el = target.closest('.dm-window');
    if (!el || el.parentElement == null || !this.rootEl().contains(el)) return null;
    const group = this.groupByEl.get(el);
    return group ? { el, group } : null;
  }

  /** The title bar is the tab strip, minus the buttons that live in it. */
  titleBarHit(e, win) {
    const header = e.target.closest('.workspace-tab-header-container');
    if (!header || header.parentElement !== win.el) return null;
    if (e.target.closest('.dm-controls, .workspace-tab-header-new-tab, .workspace-tab-header-tab-list, '
      + '.workspace-tab-header-inner-close-button, .sidebar-toggle-button, button')) return null;
    return { onTab: !!e.target.closest('.workspace-tab-header') };
  }

  onPointerDown(e) {
    const win = this.windowAt(e.target);
    if (!win) return;
    if (this.focusedId !== win.group.id) {
      this.bringToFront(win.group);
      this.renderTaskbar();
    }
    if (e.button !== 0) return;

    const handle = e.target.closest('.dm-resize');
    if (handle && handle.parentElement === win.el) {
      e.preventDefault();
      e.stopPropagation();
      this.startDrag(e, win.group, handle.dataset.dir);
      return;
    }
    const hit = this.titleBarHit(e, win);
    if (!hit) return;
    // With several tabs, dragging a tab keeps Obsidian's own tab drag.
    if (hit.onTab && this.groupLeaves(win.group).length > 1) return;
    if (!hit.onTab) {
      const leaf = this.currentLeaf(win.group);
      if (leaf) this.app.workspace.setActiveLeaf(leaf, { focus: true });
    }
    this.startDrag(e, win.group, 'move');
  }

  onNativeDragStart(e) {
    if (e.altKey) return;
    const win = this.windowAt(e.target);
    if (!win) return;
    const hit = this.titleBarHit(e, win);
    if (hit && hit.onTab && this.groupLeaves(win.group).length === 1) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  onDoubleClick(e) {
    const win = this.windowAt(e.target);
    if (win && this.titleBarHit(e, win)) this.toggleMaximize(win.group);
  }

  onControlClick(e) {
    if (!(e.target instanceof Element)) return;
    const control = e.target.closest('.dm-control');
    if (!control) return;
    const win = this.windowAt(control);
    if (!win) return;
    e.preventDefault();
    e.stopPropagation();
    if (control.dataset.action === 'minimize') this.minimize(win.group);
    else if (control.dataset.action === 'maximize') this.toggleMaximize(win.group);
    else if (control.dataset.action === 'close') this.closeGroup(win.group);
  }

  startDrag(e, group, mode) {
    const g = this.geometry(group);
    if (g.max) return;
    const start = { px: e.clientX, py: e.clientY, x: g.x, y: g.y, w: g.w, h: g.h };
    const rect = this.rootEl().getBoundingClientRect();
    const controller = new AbortController();
    const signal = controller.signal;
    let moved = false;

    const onMove = (ev) => {
      const dx = ev.clientX - start.px;
      const dy = ev.clientY - start.py;
      if (!moved) {
        if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
        moved = true;
        document.body.addClass('dm-dragging');
      }
      if (mode === 'move') {
        g.x = start.x + dx;
        g.y = start.y + dy;
      } else {
        if (mode.includes('e')) g.w = Math.max(MIN_WIDTH, start.w + dx);
        if (mode.includes('s')) g.h = Math.max(MIN_HEIGHT, start.h + dy);
        if (mode.includes('w')) {
          g.w = Math.max(MIN_WIDTH, start.w - dx);
          g.x = start.x + start.w - g.w;
        }
        if (mode.includes('n')) {
          const top = clamp(start.y + dy, 0, start.y + start.h - MIN_HEIGHT);
          g.h = start.y + start.h - top;
          g.y = top;
        }
        g.w = Math.min(g.w, Math.max(MIN_WIDTH, rect.width));
        g.h = Math.min(g.h, Math.max(MIN_HEIGHT, rect.height - TASKBAR_HEIGHT));
      }
      this.applyGeometry(group);
    };
    const onEnd = () => {
      controller.abort();
      document.body.removeClass('dm-dragging');
      if (!moved) return;
      // Keep what was applied (clamped to the desktop), not the raw pointer position.
      g.x = parseFloat(group.containerEl.style.left) || 0;
      g.y = parseFloat(group.containerEl.style.top) || 0;
      this.saveSoon();
      if (mode !== 'move') this.requestResize();
    };
    window.addEventListener('pointermove', onMove, { capture: true, signal });
    window.addEventListener('pointerup', onEnd, { capture: true, signal });
    window.addEventListener('pointercancel', onEnd, { capture: true, signal });
    window.addEventListener('blur', onEnd, { signal });
  }

  // ---- opening files ------------------------------------------------------

  onActiveLeafChange(leaf) {
    if (!this.active) return;
    const redirect = this.redirect;
    if (redirect && leaf === redirect.from && Date.now() < redirect.until && redirect.to.parent) {
      // The caller re-activated the leaf it asked for; hand focus back to the window we opened.
      this.redirect = null;
      this.app.workspace.setActiveLeaf(redirect.to, { focus: true });
      return;
    }
    if (this.shownPlaceholder && leaf !== this.shownPlaceholder) {
      // An empty window that lost focus goes back to being the hidden placeholder.
      this.shownPlaceholder = null;
      this.scheduleRefresh();
    }
    if (!this.inRoot(leaf)) return;
    const group = leaf.parent;
    if (this.isPlaceholder(group)) {
      this.scheduleRefresh();
      return;
    }
    this.decorate(group);
    const g = this.geometry(group);
    if (g.min) {
      g.min = false;
      this.saveSoon();
    }
    this.bringToFront(group);
    this.applyGeometry(group);
    this.scheduleRefresh();
  }

  /** Returns an empty leaf that sits in a tab group of its own, i.e. a new window. */
  createWindowLeaf() {
    const ws = this.app.workspace;
    let placeholder = null;
    let base = null;
    ws.iterateRootLeaves((leaf) => {
      if (!leaf.parent) return;
      if (!base) base = leaf;
      if (!placeholder && this.isPlaceholder(leaf.parent)) placeholder = leaf;
    });
    if (placeholder) return placeholder;
    const leaf = base ? ws.createLeafBySplit(base, 'vertical') : ws.createLeafInParent(ws.rootSplit, 0);
    this.refresh();
    return leaf;
  }

  leafForNavigation() {
    const ws = this.app.workspace;
    const active = ws.activeLeaf;
    if (active && this.inRoot(active) && (leafType(active) === 'empty' || this.isNewTabPage(active))) return active;
    return this.createWindowLeaf();
  }

  /**
   * "Open in new tab" becomes "open in new window". If nothing is opened in it (the plain
   * "New tab" command), the empty window is shown instead of staying a hidden placeholder.
   */
  leafForNewTab() {
    const leaf = this.createWindowLeaf();
    window.setTimeout(() => {
      if (!this.active || !leaf.parent || leafType(leaf) !== 'empty') return;
      if (this.app.workspace.activeLeaf !== leaf) return;
      if (this.settings.newTabDesktop) {
        this.showDesktopIn(leaf, true);
        return;
      }
      this.shownPlaceholder = leaf;
      this.refresh();
      this.bringToFront(leaf.parent);
      this.renderTaskbar();
    }, 150);
    return leaf;
  }

  /** True for a tab showing the desktop in place of the empty "New tab" page. */
  isNewTabPage(leaf) {
    return leaf.view instanceof FolderView && leaf.view.isNewTab;
  }

  /** Decides which leaf should really receive a file that is being opened in `leaf`. */
  redirectTarget(leaf, file) {
    if (this.duplicating || !this.active || !this.settings.openInNewWindow || !this.inRoot(leaf)) return null;
    if (leafFilePath(leaf) === file.path) return null;
    let existing = null;
    this.app.workspace.iterateRootLeaves((other) => {
      if (!existing && other !== leaf && leafFilePath(other) === file.path) existing = other;
    });
    if (existing) return existing;
    if (leafType(leaf) === 'empty' || this.isNewTabPage(leaf)) return null;
    return this.createWindowLeaf();
  }

  patchWorkspace() {
    const plugin = this;
    const ws = this.app.workspace;

    const origOpenFile = WorkspaceLeaf.prototype.openFile;
    WorkspaceLeaf.prototype.openFile = async function (file, openState) {
      let target = null;
      try {
        target = plugin.redirectTarget(this, file);
      } catch (err) {
        console.error('desktop-mode: redirect failed', err);
      }
      if (!target || target === this) return origOpenFile.call(this, file, openState);
      plugin.redirect = { from: this, to: target, until: Date.now() + 1000 };
      const result = await origOpenFile.call(target, file, openState);
      if (!openState || openState.active !== false) ws.setActiveLeaf(target, { focus: true });
      return result;
    };
    this.register(() => { WorkspaceLeaf.prototype.openFile = origOpenFile; });

    const hadOwn = Object.prototype.hasOwnProperty.call(ws, 'getLeaf');
    const origGetLeaf = ws.getLeaf;
    ws.getLeaf = function (newLeaf, ...rest) {
      const wantsTab = newLeaf === 'tab' || newLeaf === true;
      if ((!newLeaf || wantsTab) && plugin.active && plugin.settings.openInNewWindow) {
        try {
          const leaf = wantsTab ? plugin.leafForNewTab() : plugin.leafForNavigation();
          if (leaf) return leaf;
        } catch (err) {
          console.error('desktop-mode: could not create a window', err);
        }
      }
      return origGetLeaf.call(this, newLeaf, ...rest);
    };
    this.register(() => {
      if (hadOwn) ws.getLeaf = origGetLeaf;
      else delete ws.getLeaf;
    });
  }

  // ---- duplicating tabs ---------------------------------------------------

  canDuplicate(leaf) {
    if (!leaf || !leaf.view || !leaf.parent) return false;
    const type = leafType(leaf);
    return !!type && type !== 'empty';
  }

  addDuplicateItems(menu, leaf) {
    if (!menu || this.duplicateMenus.has(menu) || !this.canDuplicate(leaf)) return;
    this.duplicateMenus.add(menu);
    menu.addItem((i) => i.setTitle(t('duplicateTab')).setIcon('copy').onClick(() => this.duplicateLeaf(leaf, 'tab')));
    if (this.active) {
      menu.addItem((i) => i.setTitle(t('duplicateWindow')).setIcon('app-window').onClick(() => this.duplicateLeaf(leaf, 'window')));
    }
  }

  /**
   * Opens a copy of `leaf` (same file or view, same scroll position).
   * where = 'tab': a new tab right after it, in the same window.
   * where = 'window': a window of its own (in desktop mode).
   */
  async duplicateLeaf(leaf, where) {
    if (!this.canDuplicate(leaf)) return null;
    const ws = this.app.workspace;
    let viewState = null;
    let eState = null;
    try {
      viewState = JSON.parse(JSON.stringify(leaf.getViewState()));
    } catch (err) {
      console.error('desktop-mode: duplicate failed', err);
    }
    if (!viewState || !viewState.type || viewState.type === 'empty') {
      new Notice(t('duplicateFailed'));
      return null;
    }
    try {
      eState = leaf.getEphemeralState();
    } catch (e) { /* not supported by this view */ }
    delete viewState.pinned;
    delete viewState.group;
    viewState.active = true;

    let target = null;
    this.duplicating = true;
    try {
      if (where === 'window' && this.active) {
        target = this.createWindowLeaf();
      } else if (leaf.parent && Array.isArray(leaf.parent.children)) {
        target = ws.createLeafInParent(leaf.parent, leaf.parent.children.indexOf(leaf) + 1);
      } else {
        target = ws.getLeaf('tab');
      }
      await target.setViewState(viewState, eState || undefined);
      if (eState) {
        try { target.setEphemeralState(eState); } catch (e) { /* ignore */ }
      }
    } catch (err) {
      console.error('desktop-mode: duplicate failed', err);
      new Notice(`${t('duplicateFailed')}: ${errorMessage(err)}`);
      return null;
    } finally {
      this.duplicating = false;
    }
    ws.setActiveLeaf(target, { focus: true });
    if (this.active) {
      this.refresh();
      if (target.parent) this.activate(target.parent);
    }
    return target;
  }

  async openFile(file) {
    const ws = this.app.workspace;
    try {
      await ws.getLeaf(false).openFile(file, { active: true });
    } catch (err) {
      new Notice(errorMessage(err));
    }
  }

  async openFolderWindow(folder, forceNew) {
    const ws = this.app.workspace;
    const existing = ws.getLeavesOfType(FOLDER_VIEW)
      .find((leaf) => leaf.view instanceof FolderView && leaf.view.folderPath === folder.path);
    if (existing && !forceNew) {
      ws.setActiveLeaf(existing, { focus: true });
      return;
    }
    const leaf = this.active ? this.createWindowLeaf() : ws.getLeaf('tab');
    await leaf.setViewState({ type: FOLDER_VIEW, state: { path: folder.path }, active: true });
    ws.setActiveLeaf(leaf, { focus: true });
    this.scheduleRefresh();
  }
}

module.exports = DesktopModePlugin;
