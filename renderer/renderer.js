'use strict';

/* ---------- State ---------- */

const state = {
  tracks: [],
  byPath: new Map(), // path -> track, same tracks as `tracks`
  folders: [], // top-level folders: the roots of the folder tree
  folder: null, // folder shown in the table; null = All Tracks
  recursive: false, // the folder view also shows its subfolders' tracks
  importing: new Set(), // scopeKey()s of imports this window is waiting for
  importErrors: new Map(), // scopeKey() -> message of a failed import
  view: [], // filtered + sorted tracks currently shown
  queue: { key: null, paths: [] }, // play order: the view playback started from (see queueFromView)
  sort: { column: 'artist', dir: 1 },
  visibleColumns: null, // Set of column ids
  columnOrder: null, // array of all column ids in display order
  columnWidths: {}, // column id -> user-set width in px
  selectedPath: null,
  playingPath: null,
  editingPath: null,
  editRating: 0,
  editCover: undefined, // pending album art: undefined = unchanged, null = remove, { blob, url } = new image
  shuffle: false,
  shuffleHistory: [], // paths played before the current one, for "previous"
  shufflePlayed: new Set(), // paths played since the shuffle round started
  shuffleNext: null, // pre-picked upcoming path so it can be prefetched
};

// width: default column width in px; title has none and flexes to fill.
// Each default fits its header label plus the sort arrow.
const COLUMNS = [
  { id: 'cover', label: 'Cover', type: 'cover', width: 48 },
  { id: 'title', label: 'Title', type: 'text', always: true },
  { id: 'artist', label: 'Artist', type: 'text', width: 150 },
  { id: 'album', label: 'Album', type: 'text', width: 150 },
  { id: 'year', label: 'Release', type: 'number', width: 94 },
  { id: 'bpm', label: 'BPM', type: 'number', width: 64 },
  { id: 'key', label: 'Key', type: 'text', width: 64 },
  { id: 'rating', label: 'Rating', type: 'rating', width: 110 },
  { id: 'importedAt', label: 'Imported', type: 'date', width: 110 },
  { id: 'importDate', label: 'Import Date', type: 'date', width: 120 },
  { id: 'comment', label: 'Comments', type: 'text', width: 200 },
  { id: 'label', label: 'Label', type: 'text', width: 140 },
  { id: 'url', label: 'URL', type: 'url', width: 200 },
  { id: 'filename', label: 'Filename', type: 'text', width: 200 },
  { id: 'fileCreatedAt', label: 'Created', type: 'date', width: 110 },
  { id: 'fileModifiedAt', label: 'Modified', type: 'date', width: 110 },
  { id: 'duration', label: 'Time', type: 'duration', width: 66 },
];

const DEFAULT_VISIBLE = ['cover', 'title', 'artist', 'album', 'year', 'bpm', 'key', 'rating', 'importedAt', 'duration'];

// Versioned so saved column sets from before the cover column pick up the new default.
const COLUMNS_STORAGE_KEY = 'visibleColumns.v2';
const COLUMN_ORDER_KEY = 'columnOrder.v1';
const COLUMN_WIDTHS_KEY = 'columnWidths.v1';
const SHUFFLE_KEY = 'shuffle.v1';
const THEME_KEY = 'theme.v1'; // also read by prepaint.js before first paint
const SIDEBAR_KEY = 'sidebarHidden.v1'; // '1' = hidden; also read by prepaint.js
const SORT_KEY = 'sort.v1';
const NOW_PLAYING_KEY = 'nowPlaying.v1'; // { path, time } of the current track
const TREE_KEY = 'folderTree.v1'; // { expanded: [paths], folder, recursive }

const $ = (id) => document.getElementById(id);
const audio = new Audio();

/* ---------- Theme (light / dark) ---------- */

function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

// save=false applies a theme without making it an explicit choice, so the
// default (dark) stays until the toggle is used.
function setTheme(theme, { save = true } = {}) {
  document.documentElement.dataset.theme = theme;
  if (save) localStorage.setItem(THEME_KEY, theme);
  $('btn-theme').title = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
  waveColors = null; // canvas colors come from the theme's CSS variables
  drawWaveform();
}

/* ---------- Sidebar (left pane) ---------- */

function sidebarHidden() {
  return document.documentElement.classList.contains('sidebar-hidden');
}

// save=false only syncs the button to the state prepaint.js applied.
function setSidebarHidden(hidden, { save = true } = {}) {
  document.documentElement.classList.toggle('sidebar-hidden', hidden);
  if (save) localStorage.setItem(SIDEBAR_KEY, hidden ? '1' : '0');
  const btn = $('btn-sidebar');
  btn.title = hidden ? 'Show sidebar' : 'Hide sidebar';
  btn.setAttribute('aria-expanded', String(!hidden));
}

/* ---------- Column visibility ---------- */

function loadVisibleColumns() {
  try {
    const saved = JSON.parse(localStorage.getItem(COLUMNS_STORAGE_KEY));
    if (Array.isArray(saved) && saved.length) {
      state.visibleColumns = new Set(saved);
      state.visibleColumns.add('title');
      return;
    }
  } catch {}
  state.visibleColumns = new Set(DEFAULT_VISIBLE);
}

function saveVisibleColumns() {
  localStorage.setItem(COLUMNS_STORAGE_KEY, JSON.stringify([...state.visibleColumns]));
}

function loadColumnLayout() {
  const known = COLUMNS.map((c) => c.id);
  state.columnOrder = known;
  try {
    const saved = JSON.parse(localStorage.getItem(COLUMN_ORDER_KEY));
    if (Array.isArray(saved)) {
      // Keep saved order, drop unknown ids, append columns added since.
      const order = saved.filter((id) => known.includes(id));
      state.columnOrder = [...order, ...known.filter((id) => !order.includes(id))];
    }
  } catch {}
  try {
    const widths = JSON.parse(localStorage.getItem(COLUMN_WIDTHS_KEY));
    if (widths && typeof widths === 'object') state.columnWidths = widths;
  } catch {}
}

function saveColumnLayout() {
  localStorage.setItem(COLUMN_ORDER_KEY, JSON.stringify(state.columnOrder));
  localStorage.setItem(COLUMN_WIDTHS_KEY, JSON.stringify(state.columnWidths));
}

function buildColumnsMenu() {
  const menu = $('columns-menu');
  menu.innerHTML = '';
  for (const col of COLUMNS) {
    if (col.always) continue;
    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.visibleColumns.has(col.id);
    cb.addEventListener('change', () => {
      if (cb.checked) state.visibleColumns.add(col.id);
      else state.visibleColumns.delete(col.id);
      saveVisibleColumns();
      render();
    });
    label.append(cb, document.createTextNode(col.label));
    menu.appendChild(label);
  }
  const reset = document.createElement('button');
  reset.id = 'btn-reset-columns';
  reset.textContent = 'Reset to defaults';
  reset.addEventListener('click', () => {
    resetColumnLayout();
    closeColumnsMenu();
  });
  menu.appendChild(reset);
}

// Opens the column chooser at the pointer, kept inside the window. It stays
// open while columns are toggled; a click elsewhere or Escape closes it.
function openColumnsMenu(x, y) {
  const menu = $('columns-menu');
  buildColumnsMenu();
  menu.classList.remove('hidden');
  const margin = 8;
  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(margin, Math.min(x, window.innerWidth - width - margin))}px`;
  menu.style.top = `${Math.max(margin, Math.min(y, window.innerHeight - height - margin))}px`;
}

function closeColumnsMenu() {
  $('columns-menu').classList.add('hidden');
}

// Restores default column visibility, order and widths.
function resetColumnLayout() {
  localStorage.removeItem(COLUMNS_STORAGE_KEY);
  localStorage.removeItem(COLUMN_ORDER_KEY);
  localStorage.removeItem(COLUMN_WIDTHS_KEY);
  state.visibleColumns = new Set(DEFAULT_VISIBLE);
  state.columnOrder = COLUMNS.map((c) => c.id);
  state.columnWidths = {};
  render();
}

/* ---------- Search / filter ---------- */

// Numeric filter values: "120", "120-130", ">=4", "<100" etc.
function makeNumberPredicate(value) {
  const range = value.match(/^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/);
  if (range) {
    const lo = parseFloat(range[1]);
    const hi = parseFloat(range[2]);
    return (n) => n != null && n >= lo && n <= hi;
  }
  const cmp = value.match(/^(>=|<=|>|<|=)?(\d+(?:\.\d+)?)$/);
  if (cmp) {
    const n = parseFloat(cmp[2]);
    switch (cmp[1]) {
      case '>': return (v) => v != null && v > n;
      case '<': return (v) => v != null && v < n;
      case '>=': return (v) => v != null && v >= n;
      case '<=': return (v) => v != null && v <= n;
      default: return (v) => v != null && v === n;
    }
  }
  return null;
}

const FILTER_FIELDS = {
  title: 'text', artist: 'text', album: 'text', key: 'text', filename: 'text',
  comment: 'text', label: 'text', url: 'text',
  bpm: 'number', rating: 'number', year: 'number', release: 'number',
  imported: 'date', created: 'date', modified: 'date', importdate: 'date',
};

// filter field -> track property for the ISO date-prefix filters
const DATE_FILTER_PROPS = {
  imported: 'importedAt', created: 'fileCreatedAt', modified: 'fileModifiedAt', importdate: 'importDate',
};

function parseQuery(query) {
  const predicates = [];
  const freeWords = [];
  for (const token of query.trim().toLowerCase().split(/\s+/).filter(Boolean)) {
    const colon = token.indexOf(':');
    const field = colon > 0 ? token.slice(0, colon) : null;
    const value = colon > 0 ? token.slice(colon + 1) : null;
    if (field && FILTER_FIELDS[field] && value) {
      const kind = FILTER_FIELDS[field];
      if (kind === 'text') {
        predicates.push((t) => String(t[field] || '').toLowerCase().includes(value));
        continue;
      }
      if (kind === 'number') {
        const prop = field === 'release' ? 'year' : field;
        const pred = makeNumberPredicate(value);
        if (pred) {
          predicates.push((t) => pred(t[prop]));
          continue;
        }
      }
      if (kind === 'date') {
        // Matches the ISO date prefix: imported:2026 or modified:2026-07
        const prop = DATE_FILTER_PROPS[field];
        predicates.push((t) => (t[prop] || '').startsWith(value));
        continue;
      }
    }
    freeWords.push(token);
  }
  if (freeWords.length) {
    predicates.push((t) => {
      const haystack = `${t.title} ${t.artist} ${t.album} ${t.key} ${t.comment || ''} ${t.label || ''}`.toLowerCase();
      return freeWords.every((w) => haystack.includes(w));
    });
  }
  return predicates;
}

/* ---------- Sorting ---------- */

function loadSort() {
  try {
    const saved = JSON.parse(localStorage.getItem(SORT_KEY));
    const col = saved && COLUMNS.find((c) => c.id === saved.column);
    if (col && col.type !== 'cover' && (saved.dir === 1 || saved.dir === -1)) {
      state.sort = { column: col.id, dir: saved.dir };
    }
  } catch {}
}

function saveSort() {
  localStorage.setItem(SORT_KEY, JSON.stringify(state.sort));
}

function compareTracks(a, b) {
  const { column, dir } = state.sort;
  let va = a[column];
  let vb = b[column];
  const empty = (v) => v == null || v === '';
  if (empty(va) && empty(vb)) return 0;
  if (empty(va)) return 1; // empties always last
  if (empty(vb)) return -1;
  let result;
  if (typeof va === 'number' && typeof vb === 'number') {
    result = va - vb;
  } else {
    result = String(va).localeCompare(String(vb), undefined, { sensitivity: 'base', numeric: true });
  }
  if (result === 0) result = a.title.localeCompare(b.title);
  return result * dir;
}

/* ---------- Formatting ---------- */

function formatDuration(seconds) {
  if (seconds == null) return '';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatDate(iso) {
  return iso ? iso.slice(0, 10) : '';
}

function starsHtmlInto(el, rating, interactive) {
  el.innerHTML = '';
  for (let i = 1; i <= 5; i++) {
    const star = document.createElement('span');
    star.textContent = '★';
    if (rating != null && i <= rating) star.classList.add('on');
    if (interactive) star.dataset.star = i;
    el.appendChild(star);
  }
}

/* ---------- Rendering ---------- */

function visibleColumnDefs() {
  const byId = new Map(COLUMNS.map((c) => [c.id, c]));
  return state.columnOrder
    .map((id) => byId.get(id))
    .filter((c) => c.always || state.visibleColumns.has(c.id));
}

/* Column reordering: headers are draggable; drop before/after another header. */
let dragColumnId = null;

function moveColumn(sourceId, targetId, before) {
  if (!sourceId || sourceId === targetId) return;
  const order = state.columnOrder.filter((id) => id !== sourceId);
  const at = order.indexOf(targetId);
  if (at === -1) return;
  order.splice(before ? at : at + 1, 0, sourceId);
  state.columnOrder = order;
  saveColumnLayout();
  render();
}

function attachHeaderDrag(th, col) {
  th.draggable = true;
  th.addEventListener('dragstart', (e) => {
    dragColumnId = col.id;
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  });
  th.addEventListener('dragover', (e) => {
    if (!dragColumnId || dragColumnId === col.id) return;
    e.preventDefault();
    const rect = th.getBoundingClientRect();
    const before = e.clientX < rect.left + rect.width / 2;
    th.classList.toggle('drop-before', before);
    th.classList.toggle('drop-after', !before);
  });
  th.addEventListener('dragleave', () => th.classList.remove('drop-before', 'drop-after'));
  th.addEventListener('drop', (e) => {
    e.preventDefault();
    const before = th.classList.contains('drop-before');
    th.classList.remove('drop-before', 'drop-after');
    moveColumn(dragColumnId, col.id, before);
    dragColumnId = null;
  });
  th.addEventListener('dragend', () => {
    dragColumnId = null;
    for (const cell of $('header-row').children) cell.classList.remove('drop-before', 'drop-after');
  });
}

/* Column resizing: a thin handle on the right edge of each header. */

// Set while a resize drag ends so the click it produces doesn't sort.
let suppressSortClick = false;

// Keeps the table wide enough for the current column widths; while a column
// is dragged wider than the viewport this lets the edge follow the pointer
// (the container scrolls) instead of squeezing the other columns.
function applyTableMinWidth() {
  const minWidth = visibleColumnDefs().reduce(
    (sum, col) => sum + (state.columnWidths[col.id] || col.width || TITLE_MIN_WIDTH),
    0
  );
  $('tracks').style.minWidth = `${minWidth}px`;
}

function makeResizeHandle(th, col) {
  const handle = document.createElement('span');
  handle.className = 'col-resize';
  handle.addEventListener('click', (e) => e.stopPropagation());
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return; // a right-click opens the column chooser instead
    e.preventDefault();
    e.stopPropagation();
    try {
      handle.setPointerCapture(e.pointerId); // keep receiving moves outside the window
    } catch {}
    const startX = e.clientX;
    const startWidth = th.getBoundingClientRect().width;
    th.draggable = false; // don't start a reorder-drag from the handle
    document.body.classList.add('col-resizing'); // col-resize cursor everywhere
    let frame = null;
    let lastX = startX;
    const apply = () => {
      frame = null;
      const width = Math.max(40, Math.round(startWidth + lastX - startX));
      state.columnWidths[col.id] = width;
      th.style.width = `${width}px`;
      applyTableMinWidth();
    };
    const onMove = (ev) => {
      lastX = ev.clientX;
      // Coalesce moves to one layout per frame; reflowing the whole
      // fixed-layout table on every pointermove is what felt sluggish.
      if (!frame) frame = requestAnimationFrame(apply);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (frame) cancelAnimationFrame(frame);
      apply();
      th.draggable = true;
      document.body.classList.remove('col-resizing');
      saveColumnLayout();
      // The pointerup also dispatches a click on the header; swallow it.
      suppressSortClick = true;
      setTimeout(() => {
        suppressSortClick = false;
      }, 0);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });
  return handle;
}

// Room the flexible title column needs before the table scrolls horizontally.
// Chosen so the default columns fit a 1280px window without scrolling.
const TITLE_MIN_WIDTH = 140;

function renderHeader() {
  const row = $('header-row');
  row.innerHTML = '';
  applyTableMinWidth();
  for (const col of visibleColumnDefs()) {
    const th = document.createElement('th');
    th.classList.add(`col-${col.id}`);
    const width = state.columnWidths[col.id] || col.width;
    if (width) th.style.width = `${width}px`;
    th.title =
      (col.type === 'cover' ? 'Drag to reorder' : `Sort by ${col.label} · drag to reorder`) +
      ' · right-click to show/hide columns';
    if (col.type !== 'cover') {
      // The cover column has no label and isn't sortable.
      if (['number', 'duration'].includes(col.type)) th.classList.add('num');
      // Label and sort arrow are separate so a narrow column truncates the
      // label, never the arrow.
      const inner = document.createElement('span');
      inner.className = 'th-inner';
      const label = document.createElement('span');
      label.className = 'th-label';
      label.textContent = col.label;
      inner.appendChild(label);
      if (state.sort.column === col.id) {
        th.classList.add('sorted');
        const arrow = document.createElement('span');
        arrow.className = 'sort-arrow';
        arrow.textContent = state.sort.dir === 1 ? '▲' : '▼';
        inner.appendChild(arrow);
      }
      th.appendChild(inner);
      th.addEventListener('click', () => {
        if (suppressSortClick) return; // click was the tail end of a resize
        if (state.sort.column === col.id) state.sort.dir *= -1;
        else state.sort = { column: col.id, dir: 1 };
        saveSort();
        render();
      });
    }
    attachHeaderDrag(th, col);
    th.appendChild(makeResizeHandle(th, col));
    row.appendChild(th);
  }
}

function renderRows() {
  const tbody = $('track-rows');
  tbody.innerHTML = '';
  const cols = visibleColumnDefs();
  const fragment = document.createDocumentFragment();

  for (const track of state.view) {
    const tr = document.createElement('tr');
    tr.dataset.path = track.path;
    if (track.path === state.selectedPath) tr.classList.add('selected');
    if (track.path === state.playingPath) tr.classList.add('playing');

    for (const col of cols) {
      const td = document.createElement('td');
      td.className = `col-${col.id}`;
      switch (col.type) {
        case 'cover': {
          const box = document.createElement('span');
          box.className = 'cover-box';
          // Tracks the cover cache knows have no art just show the ♪
          // placeholder. Others 404 if they have none; the img is dropped then.
          if (!track.art || track.art.file) {
            const img = document.createElement('img');
            img.loading = 'lazy';
            img.alt = '';
            img.addEventListener('error', () => img.remove());
            img.src = coverSrc(track);
            box.appendChild(img);
          }
          td.appendChild(box);
          break;
        }
        case 'rating': {
          const span = document.createElement('span');
          span.className = 'stars';
          starsHtmlInto(span, track.rating, true);
          td.appendChild(span);
          break;
        }
        case 'url': {
          if (track.url) {
            const a = document.createElement('a');
            a.href = track.url;
            a.textContent = track.url.replace(/^https?:\/\//i, '');
            a.title = track.url;
            a.target = '_blank';
            a.rel = 'noopener';
            // Following the link should not also select or play the row.
            a.addEventListener('click', (e) => e.stopPropagation());
            a.addEventListener('dblclick', (e) => e.stopPropagation());
            td.appendChild(a);
          }
          break;
        }
        case 'duration':
          td.textContent = formatDuration(track.duration);
          td.classList.add('num');
          break;
        case 'date':
          td.textContent = formatDate(track[col.id]);
          break;
        case 'number':
          td.textContent = track[col.id] ?? '';
          td.classList.add('num');
          break;
        default:
          td.textContent = track[col.id] ?? '';
      }
      tr.appendChild(td);
    }
    fragment.appendChild(tr);
  }
  tbody.appendChild(fragment);
  renderEmptyState();
}

// A message in place of the table: the library is empty, or the selected
// folder has no tracks (still importing, unreadable, or no audio files).
function renderEmptyState() {
  let text = null;
  if (!state.folders.length && !state.tracks.length) {
    text = 'Your library is empty.';
  } else if (!state.folder && !state.tracks.length) {
    text = 'Select a folder on the left to import its tracks.';
  } else if (state.folder && !state.view.length && !$('search').value.trim()) {
    const key = scopeKey(state.folder, state.recursive);
    if (state.importing.has(key)) text = 'Importing…';
    else if (state.importErrors.has(key)) text = state.importErrors.get(key);
    else if (state.recursive) text = 'No audio files in this folder or its subfolders.';
    else if (hasSubfolders(state.folder)) text = 'No audio files directly in this folder. Turn on "Include subfolders" to see the tracks below it.';
    else text = 'No audio files in this folder.';
  }
  $('empty-state').classList.toggle('hidden', text === null);
  if (text !== null) $('empty-text').textContent = text;
  $('btn-add-folder-empty').classList.toggle('hidden', state.folders.length > 0);
}

// Title, path and track count of what the table shows, the subfolders
// toggle, and whether that folder is being imported.
function renderViewHeader() {
  const folder = state.folder;
  $('view-title').textContent = folder ? folderName(folder) : 'All Tracks';
  $('view-path').textContent = folder || '';
  $('view-path').title = folder || '';
  $('subfolders-toggle').classList.toggle('hidden', !folder);
  $('chk-subfolders').checked = state.recursive;
  const key = folder && scopeKey(folder, state.recursive);
  const importing = Boolean(key) && state.importing.has(key);
  const error = key ? state.importErrors.get(key) : null;
  const status = $('view-status');
  status.classList.toggle('hidden', !importing && !error);
  status.classList.toggle('error', !importing && Boolean(error));
  $('view-status-text').textContent = importing ? 'Importing…' : error || '';
  status.title = importing ? '' : error || '';
  const n = state.view.length;
  $('view-count').textContent = n === 1 ? '1 track' : `${n} tracks`;
}

function renderSidebar() {
  const n = state.tracks.length;
  $('track-count').textContent = n === 1 ? '1 track in library' : `${n} tracks in library`;
}

function folderName(folder) {
  return folder.split(/[\\/]/).filter(Boolean).pop() || folder;
}

function render() {
  const predicates = parseQuery($('search').value);
  state.view = state.tracks.filter((t) => inViewFolder(t.path) && predicates.every((p) => p(t)));
  state.view.sort(compareTracks);
  // While the list playback started from is shown, the queue follows it
  // (re-sorting, edits, newly imported tracks).
  if (state.queue.key === viewKey()) state.queue.paths = state.view.map((t) => t.path);
  renderHeader();
  renderRows();
  renderViewHeader();
  renderSidebar();
  renderNowPlaying();
}

// Coalesces re-renders while an import streams in tracks.
let renderTimer = null;
function scheduleRender() {
  if (!renderTimer) {
    renderTimer = setTimeout(() => {
      renderTimer = null;
      render();
    }, 300);
  }
}

/* ---------- Folder tree ---------- */

// The sidebar tree starts at the library's top-level folders. Subfolders are
// listed when a folder is first expanded; selecting a folder shows its tracks
// and imports it (new, changed and deleted files), which also queues caching
// of its waveforms and cover art.
const tree = {
  children: new Map(), // folder -> [{ name, path, hasChildren }]
  loading: new Set(), // folders whose listing is in flight
  errors: new Map(), // folder -> why it couldn't be listed
  expanded: new Set(),
};

const CHEVRON_SVG =
  '<svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const REMOVE_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8m0-8-8 8"/></svg>';

// Returns whether a saved tree state was found.
function loadTreeState() {
  try {
    const saved = JSON.parse(localStorage.getItem(TREE_KEY));
    if (saved && typeof saved === 'object') {
      if (Array.isArray(saved.expanded)) {
        tree.expanded = new Set(saved.expanded.filter((p) => typeof p === 'string'));
      }
      if (typeof saved.folder === 'string') state.folder = saved.folder;
      state.recursive = saved.recursive === true;
      return true;
    }
  } catch {}
  return false;
}

function saveTreeState() {
  localStorage.setItem(
    TREE_KEY,
    JSON.stringify({ expanded: [...tree.expanded], folder: state.folder, recursive: state.recursive })
  );
}

// Parent folder of a path, in the library's path format ("/a/b/c.mp3" -> "/a/b").
function dirOf(p) {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  if (i < 0) return '';
  const dir = p.slice(0, i);
  // A filesystem root keeps its separator: "/" or "C:\\".
  return dir === '' || /^[A-Za-z]:$/.test(dir) ? p.slice(0, i + 1) : dir;
}

function isWithinFolder(p, folder) {
  return p === folder || isInFolder(p, folder);
}

// The top-level folder a path is in (the innermost, if they nest), or null.
function rootOf(p) {
  let best = null;
  for (const f of state.folders) {
    if (isWithinFolder(p, f) && (!best || f.length > best.length)) best = f;
  }
  return best;
}

// Identifies an import: a folder, with or without its subfolders.
function scopeKey(folder, recursive) {
  return `${recursive ? 'r' : 'd'}:${folder}`;
}

// From the folder's own listing, or else its entry in the parent's; false
// if neither was listed yet.
function hasSubfolders(folder) {
  const children = tree.children.get(folder);
  if (children) return children.length > 0;
  const siblings = tree.children.get(dirOf(folder)) || [];
  const entry = siblings.find((e) => e.path === folder);
  return Boolean(entry && entry.hasChildren);
}

// Whether a track belongs in the table's current folder view.
function inViewFolder(trackPath) {
  if (!state.folder) return true;
  return state.recursive ? isInFolder(trackPath, state.folder) : dirOf(trackPath) === state.folder;
}

function renderTree() {
  const container = $('folder-tree');
  const scrollTop = container.scrollTop;
  const fragment = document.createDocumentFragment();
  const addRows = (entries, depth) => {
    for (const entry of entries) {
      fragment.appendChild(treeRow(entry, depth));
      const children = tree.children.get(entry.path);
      if (children && tree.expanded.has(entry.path)) addRows(children, depth + 1);
    }
  };
  addRows(state.folders.map((f) => ({ name: folderName(f), path: f, hasChildren: true, root: true })), 0);
  container.replaceChildren(fragment);
  container.scrollTop = scrollTop;
  $('nav-all').classList.toggle('active', state.folder === null);
}

function treeRow(entry, depth) {
  const row = document.createElement('div');
  row.className = 'tree-row';
  row.dataset.path = entry.path;
  row.style.paddingLeft = `${2 + depth * 14}px`;
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-level', String(depth + 1));
  const children = tree.children.get(entry.path);
  const expandable = children ? children.length > 0 : entry.hasChildren;
  const open = expandable && tree.expanded.has(entry.path);
  const selected = state.folder === entry.path;
  const error = tree.errors.get(entry.path);
  row.classList.toggle('root', Boolean(entry.root));
  row.classList.toggle('selected', selected);
  row.classList.toggle('error', Boolean(error));
  row.setAttribute('aria-selected', String(selected));
  if (expandable) row.setAttribute('aria-expanded', String(open));
  row.title = error ? `${entry.path}\n${error}` : entry.path;

  const toggle = document.createElement('span');
  toggle.className = 'tree-toggle';
  if (tree.loading.has(entry.path) && !children) {
    toggle.innerHTML = '<span class="spinner"></span>';
  } else {
    toggle.innerHTML = CHEVRON_SVG;
    toggle.classList.toggle('open', open);
    toggle.classList.toggle('leaf', !expandable);
  }
  const name = document.createElement('span');
  name.className = 'tree-name';
  name.textContent = entry.name;
  row.append(toggle, name);
  if (entry.root) {
    // × button, shown on hover: removes the folder from the library.
    const remove = document.createElement('button');
    remove.className = 'folder-remove';
    remove.title = 'Remove folder from library';
    remove.setAttribute('aria-label', `Remove ${entry.name} from library`);
    remove.innerHTML = REMOVE_SVG;
    row.appendChild(remove);
  }
  return row;
}

// Lists a folder's subfolders. A listing already shown stays up while it is
// refreshed (force), so the tree doesn't flicker.
async function loadChildren(folder, { force = false } = {}) {
  if (tree.loading.has(folder) || (tree.children.has(folder) && !force)) return;
  tree.loading.add(folder);
  renderTree();
  let result;
  try {
    result = await window.api.listDir(folder);
  } catch (err) {
    result = { ok: false, error: String((err && err.message) || err) };
  }
  tree.loading.delete(folder);
  if (result && result.ok) {
    tree.children.set(folder, result.dirs);
    tree.errors.delete(folder);
  } else {
    // Collapse it, so expanding again retries.
    tree.children.delete(folder);
    tree.errors.set(folder, (result && result.error) || 'Cannot read folder');
    tree.expanded.delete(folder);
    saveTreeState();
  }
  renderTree();
  if (state.folder === folder) renderEmptyState(); // its hint depends on the subfolders
}

function toggleFolder(folder) {
  if (tree.expanded.has(folder)) {
    tree.expanded.delete(folder);
  } else {
    tree.expanded.add(folder);
    tree.errors.delete(folder);
    loadChildren(folder, { force: true }); // re-list: folders may have changed on disk
  }
  saveTreeState();
  renderTree();
}

// Shows a folder's tracks (null: All Tracks) and imports the folder.
// Tracks imported before show right away, new ones stream in.
function selectFolder(folder) {
  const changed = state.folder !== folder;
  state.folder = folder;
  saveTreeState();
  renderTree();
  if (changed) $('table-container').scrollTop = 0;
  render();
  if (folder) importFolder(folder);
}

async function importFolder(folder, recursive = state.recursive) {
  const key = scopeKey(folder, recursive);
  if (state.importing.has(key)) return;
  state.importing.add(key);
  state.importErrors.delete(key);
  renderViewHeader();
  renderEmptyState();
  let result;
  try {
    result = await window.api.importDir(folder, recursive);
  } catch (err) {
    result = { ok: false, error: String((err && err.message) || err) };
  }
  state.importing.delete(key);
  if (result && result.ok) mergeTracks(result.tracks, result.removed);
  else state.importErrors.set(key, (result && result.error) || 'Import failed');
  render();
}

function setRecursive(on) {
  state.recursive = on;
  saveTreeState();
  render();
  if (state.folder) importFolder(state.folder);
}

// Opens the tree down to a folder and selects it (after adding a folder).
async function revealFolder(folder) {
  const root = rootOf(folder);
  if (!root) return;
  const chain = [folder];
  for (let p = folder; p !== root; ) {
    const parent = dirOf(p);
    if (!parent || parent === p) break;
    chain.unshift(parent);
    p = parent;
  }
  for (const p of chain) tree.expanded.add(p);
  selectFolder(folder);
  await Promise.all(chain.map((p) => loadChildren(p)));
  const row = $('folder-tree').querySelector(`[data-path="${CSS.escape(folder)}"]`);
  if (row) row.scrollIntoView({ block: 'nearest' });
}

// Applies tracks that were imported, changed or removed.
function mergeTracks(upserted = [], removed = []) {
  for (const p of removed) state.byPath.delete(p);
  for (const t of upserted) state.byPath.set(t.path, t);
  state.tracks = [...state.byPath.values()];
}

// Updates selection/playing classes without rebuilding the table, so the row
// nodes survive between the two clicks of a double-click.
function updateRowHighlights() {
  for (const tr of $('track-rows').children) {
    tr.classList.toggle('selected', tr.dataset.path === state.selectedPath);
    tr.classList.toggle('playing', tr.dataset.path === state.playingPath);
  }
}

/* ---------- Keyboard selection ---------- */

// Scrolls just enough to show the row, keeping it out from under the
// sticky header.
function scrollRowIntoView(row) {
  const container = $('table-container');
  const top = container.getBoundingClientRect().top + $('header-row').getBoundingClientRect().height;
  const bottom = container.getBoundingClientRect().top + container.clientHeight;
  const r = row.getBoundingClientRect();
  if (r.top < top) container.scrollTop -= top - r.top;
  else if (r.bottom > bottom) container.scrollTop += r.bottom - bottom;
}

// Selects the track at a position in the current (filtered, sorted) list.
function selectIndex(index) {
  if (!state.view.length) return;
  const i = Math.min(Math.max(index, 0), state.view.length - 1);
  state.selectedPath = state.view[i].path;
  updateRowHighlights();
  const row = $('track-rows').children[i];
  if (row) scrollRowIntoView(row);
}

// Up/Down: previous/next track; starts at the first one when nothing in the
// list is selected (e.g. the selection was filtered out by the search).
function moveSelection(offset) {
  const index = state.view.findIndex((t) => t.path === state.selectedPath);
  selectIndex(index === -1 ? 0 : index + offset);
}

/* ---------- Playback ---------- */

function trackByPath(path) {
  return state.byPath.get(path) || null;
}

/* Play queue: next/previous follow the list playback was started from, so
   browsing other folders meanwhile doesn't change what plays next. */

// Identifies a list: folder (with/without subfolders) and search.
function viewKey() {
  return JSON.stringify([state.folder, Boolean(state.folder) && state.recursive, $('search').value.trim().toLowerCase()]);
}

function queueFromView() {
  state.queue = { key: viewKey(), paths: state.view.map((t) => t.path) };
}

// Plays a track picked in the table; its list becomes the queue.
function playFromView(path) {
  queueFromView();
  playTrack(path);
}

// Cover art URL of a track. The file's modification time is part of it, so
// art that changed (edited here, or by another tagger and rescanned) isn't
// served from the image cache.
// The cover URL changes whenever the picture may have: with the cached
// image's name (a hash of it) once the cover cache knows it, else with the
// file's modification time.
function coverSrc(track) {
  return window.api.coverUrl(track.path, (track.art && track.art.file) || track.fileModifiedAt);
}

// Swaps the player-bar artwork; on a 404 (no embedded art) the img is
// removed so the ♪ placeholder of .cover-box shows. Runs on every render, so
// it only touches the img when the URL changed.
function setNowPlayingCover(track) {
  const box = $('np-cover');
  const src = coverSrc(track);
  if (box.dataset.src === src) return;
  box.dataset.src = src;
  box.innerHTML = '';
  const img = document.createElement('img');
  img.alt = '';
  img.addEventListener('error', () => img.remove());
  img.src = src;
  box.appendChild(img);
}

// autoplay=false + startAt load a track paused at a position (used to
// restore the last session's track).
function playTrack(path, { fromHistory = false, autoplay = true, startAt = 0 } = {}) {
  const track = trackByPath(path);
  if (!track) return;
  if (state.shuffle && !fromHistory && state.playingPath && state.playingPath !== path) {
    state.shuffleHistory.push(state.playingPath);
  }
  state.shufflePlayed.add(path);
  state.shuffleNext = null;
  state.playingPath = path;
  state.selectedPath = path;
  audio.src = window.api.audioUrl(path);
  if (startAt > 0) {
    audio.addEventListener('loadedmetadata', () => {
      // Skip if another track was started meanwhile; a position at the very
      // end (track had finished) restarts from the beginning instead.
      if (state.playingPath === path && startAt < audio.duration - 1) audio.currentTime = startAt;
    }, { once: true });
  }
  if (autoplay) audio.play().catch(() => {}); // prefetch of the next track starts on 'play'
  saveNowPlaying(startAt);
  renderNowPlaying();
  loadWaveform(path);
  updateRowHighlights();
}

// Fills the player bar's artwork and track text: title, artist, BPM and key.
// Also runs on every render(), so tag edits to the playing track show up right
// away. Keeps the last values if the track left the library while still playing.
function renderNowPlaying() {
  const track = state.playingPath && trackByPath(state.playingPath);
  if (!track) return;
  setNowPlayingCover(track);
  const NBSP = '\u00a0'; // keeps an empty line's height
  $('np-title').textContent = track.title || NBSP;
  $('np-artist').textContent = track.artist || NBSP;
  for (const [id, value] of [['np-bpm', track.bpm], ['np-key', track.key]]) {
    const text = value == null || value === '' ? '–' : String(value);
    $(id).textContent = text;
    $(id).title = text === '–' ? '' : text; // full value if it's cut off
  }
}

/* ---------- Remembered track ---------- */

let nowPlayingSavedTime = 0; // playback position of the last save

function saveNowPlaying(time = audio.currentTime || 0) {
  if (!state.playingPath) return;
  nowPlayingSavedTime = time;
  localStorage.setItem(NOW_PLAYING_KEY, JSON.stringify({ path: state.playingPath, time: Math.floor(time) }));
}

// Loads last session's track paused at its position and scrolls to it.
function restoreNowPlaying() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(NOW_PLAYING_KEY));
  } catch {}
  if (!saved || typeof saved.path !== 'string' || !trackByPath(saved.path)) return;
  queueFromView();
  playTrack(saved.path, { autoplay: false, startAt: Number(saved.time) || 0 });
  const row = [...$('track-rows').children].find((tr) => tr.dataset.path === saved.path);
  if (row) row.scrollIntoView({ block: 'center' });
}

/* ---------- Waveform ---------- */

const wave = {
  peaks: null, // Float32Array (normalized 0..1) for the playing track
  loadingPath: null,
  cache: new Map(), // path -> peaks
};

const WAVE_BUCKETS = 1000;
const WAVE_CACHE_MAX = 20;

let audioCtx = null;
function getAudioCtx() {
  if (!audioCtx) audioCtx = new AudioContext();
  return audioCtx;
}

function computePeaks(audioBuffer, buckets) {
  const ch0 = audioBuffer.getChannelData(0);
  const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
  const peaks = new Float32Array(buckets);
  const perBucket = Math.max(1, Math.floor(ch0.length / buckets));
  for (let i = 0; i < buckets; i++) {
    const start = i * perBucket;
    const end = Math.min(start + perBucket, ch0.length);
    let max = 0;
    for (let j = start; j < end; j += 4) {
      const a = Math.abs(ch0[j]);
      if (a > max) max = a;
      if (ch1) {
        const b = Math.abs(ch1[j]);
        if (b > max) max = b;
      }
    }
    peaks[i] = max;
  }
  let overall = 0;
  for (const p of peaks) if (p > overall) overall = p;
  if (overall > 0) for (let i = 0; i < peaks.length; i++) peaks[i] /= overall;
  return peaks;
}

// Decodes the track and computes peaks, persisting them via the api so the
// next load (any session, any client) is instant. Returns null for
// undecodable formats.
async function decodeAndStorePeaks(path) {
  try {
    const data = await window.api.readAudio(path);
    if (!data) return null;
    const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    const decoded = await getAudioCtx().decodeAudioData(buf);
    const peaks = computePeaks(decoded, WAVE_BUCKETS);
    window.api.saveWaveform(path, Array.from(peaks));
    return peaks;
  } catch {
    return null;
  }
}

function rememberPeaks(path, peaks) {
  wave.cache.set(path, peaks);
  if (wave.cache.size > WAVE_CACHE_MAX) {
    wave.cache.delete(wave.cache.keys().next().value);
  }
}

async function loadWaveform(path) {
  wave.loadingPath = path;
  if (wave.cache.has(path)) {
    wave.peaks = wave.cache.get(path);
    drawWaveform();
    return;
  }
  wave.peaks = null;
  drawWaveform(); // flat placeholder while loading
  const peaks = (await window.api.getWaveform(path)) || (await decodeAndStorePeaks(path));
  if (!peaks) return; // undecodable: placeholder stays, click-seek still works
  rememberPeaks(path, peaks);
  if (wave.loadingPath === path) {
    wave.peaks = peaks;
    drawWaveform();
  }
}

// Bar colors from the --wave-* CSS variables; reset by setTheme().
let waveColors = null;

function readWaveColors() {
  const css = getComputedStyle(document.documentElement);
  const get = (name) => css.getPropertyValue(name).trim();
  return {
    bar: get('--wave'),
    reflect: get('--wave-reflect'),
    played: get('--wave-played'),
    playedReflect: get('--wave-played-reflect'),
  };
}

function drawWaveform() {
  if (!waveColors) waveColors = readWaveColors();
  const colors = waveColors;
  const canvas = $('waveform');
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const progress = audio.duration ? audio.currentTime / audio.duration : 0;
  const barWidth = 2;
  const gap = 1;
  const step = barWidth + gap;
  const bars = Math.max(1, Math.floor(w / step));
  const topHeight = h * 0.66;
  const bottomHeight = h - topHeight - 2;

  for (let i = 0; i < bars; i++) {
    const peak = wave.peaks
      ? wave.peaks[Math.floor((i / bars) * wave.peaks.length)]
      : 0.08; // flat line before peaks are ready
    const played = (i + 0.5) / bars <= progress;
    const x = i * step;
    const barH = Math.max(1, peak * topHeight);
    ctx.fillStyle = played ? colors.played : colors.bar;
    ctx.fillRect(x, topHeight - barH, barWidth, barH);
    // SoundCloud-style lighter reflection below the baseline
    ctx.fillStyle = played ? colors.playedReflect : colors.reflect;
    ctx.fillRect(x, topHeight + 2, barWidth, Math.max(1, peak * bottomHeight));
  }
}

// Warm the HTTP/disk cache with the next track in the current view so the
// transition on "ended" (or next-click) starts with no fetch delay. In the
// Electron build audio comes from file:// and this is unnecessary, so skip it.
let prefetchedPath = null;
function prefetchNextTrack() {
  const url = window.api.audioUrl(state.playingPath);
  if (!url.startsWith('/')) return;
  const next = upcomingTrack();
  if (!next || next.path === prefetchedPath) return;
  prefetchedPath = next.path;
  fetch(window.api.audioUrl(next.path)).then((r) => r.arrayBuffer()).catch(() => {});
}

// Queue paths still in the library (tracks can leave while queued).
function queuePaths() {
  return state.queue.paths.filter((p) => state.byPath.has(p));
}

// The track "next" would play: a random not-yet-played one from the queue
// in shuffle mode (starting a new round once all were played), else the
// following one. The shuffle pick is cached so prefetch and play agree.
function upcomingTrack() {
  const paths = queuePaths();
  if (!state.shuffle) {
    const index = paths.indexOf(state.playingPath);
    return index === -1 ? null : trackByPath(paths[index + 1]);
  }
  if (state.shuffleNext && paths.includes(state.shuffleNext)) return trackByPath(state.shuffleNext);
  const others = paths.filter((p) => p !== state.playingPath);
  let candidates = others.filter((p) => !state.shufflePlayed.has(p));
  if (!candidates.length) {
    state.shufflePlayed = new Set(state.playingPath ? [state.playingPath] : []);
    candidates = others;
  }
  if (!candidates.length) return null;
  state.shuffleNext = candidates[Math.floor(Math.random() * candidates.length)];
  return trackByPath(state.shuffleNext);
}

function setShuffle(on) {
  state.shuffle = on;
  state.shuffleHistory = [];
  state.shufflePlayed = new Set(state.playingPath ? [state.playingPath] : []);
  state.shuffleNext = null;
  localStorage.setItem(SHUFFLE_KEY, on ? '1' : '0');
  $('btn-shuffle').classList.toggle('active', on);
  if (state.playingPath) prefetchNextTrack();
}

function stepTrack(offset) {
  if (!state.playingPath) return;
  if (state.shuffle) {
    if (offset > 0) {
      const next = upcomingTrack();
      if (next) playTrack(next.path);
    } else {
      // Skip history entries that are no longer in the library.
      while (state.shuffleHistory.length) {
        const prev = state.shuffleHistory.pop();
        if (trackByPath(prev)) return playTrack(prev, { fromHistory: true });
      }
    }
    return;
  }
  const paths = queuePaths();
  const index = paths.indexOf(state.playingPath);
  const next = index === -1 ? 0 : index + offset;
  if (next < 0 || next >= paths.length) return;
  playTrack(paths[next]);
}

function togglePlay() {
  if (!audio.src) {
    if (!state.view.length) return;
    const selected = state.view.some((t) => t.path === state.selectedPath);
    playFromView(selected ? state.selectedPath : state.view[0].path);
    return;
  }
  if (audio.paused) audio.play().catch(() => {});
  else audio.pause();
}

/* ---------- Media keys ---------- */

// Keyboard media keys arrive through the Media Session API (on Linux via
// MPRIS, the same path as the desktop's media controls), also while the
// window is unfocused. Previous/Next act like the player-bar buttons;
// Play/Pause needs no handler, the browser applies it to the <audio> element.
function wireMediaKeys() {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.setActionHandler('previoustrack', () => stepTrack(-1));
  navigator.mediaSession.setActionHandler('nexttrack', () => stepTrack(1));
}

// Both icons are in the markup; the class picks which one shows.
function updatePlayButton() {
  const btn = $('btn-play');
  btn.classList.toggle('playing', !audio.paused);
  btn.title = audio.paused ? 'Play' : 'Pause';
}

/* ---------- Volume (SoundCloud-style) ---------- */

// Click the speaker to mute/unmute; hover it for a vertical slider.
// Keys as on SoundCloud: M mutes, Shift+Up/Down step the volume.
const VOLUME_KEY = 'volume.v1';
const VOLUME_STEP = 0.1;
const volume = { level: 0.8, muted: false };
let volumeDragging = false;
let volumeCloseTimer = null;

function loadVolume() {
  try {
    const saved = JSON.parse(localStorage.getItem(VOLUME_KEY));
    if (saved && typeof saved.level === 'number') {
      volume.level = Math.min(1, Math.max(0, saved.level));
      volume.muted = !!saved.muted;
    }
  } catch {}
  setVolume(volume.level, { muted: volume.muted, save: false });
}

// Changing the level also unmutes, as on SoundCloud. save=false while
// dragging; the final value is saved on release.
function setVolume(level, { muted = false, save = true } = {}) {
  volume.level = Math.round(Math.min(1, Math.max(0, level)) * 100) / 100;
  volume.muted = muted;
  audio.volume = volume.level;
  audio.muted = muted;
  renderVolume();
  if (save) localStorage.setItem(VOLUME_KEY, JSON.stringify(volume));
}

function toggleMute() {
  if (volume.muted || volume.level === 0) {
    setVolume(volume.level || 0.5); // dragged down to 0: come back audible
  } else {
    setVolume(volume.level, { muted: true });
  }
}

function renderVolume() {
  const effective = volume.muted ? 0 : volume.level;
  const pct = `${Math.round(effective * 100)}%`;
  $('volume-fill').style.height = pct;
  $('volume-handle').style.bottom = pct;
  $('volume-slider').setAttribute('aria-valuenow', Math.round(effective * 100));
  const btn = $('btn-volume');
  btn.dataset.level = effective === 0 ? 'muted' : effective < 0.5 ? 'low' : 'high';
  btn.title = effective === 0 ? 'Unmute (M)' : 'Mute (M)';
}

function openVolumePopup() {
  clearTimeout(volumeCloseTimer);
  $('volume-wrap').classList.add('open');
}

// Closes after a short delay unless the pointer came back, a drag is in
// progress, or the slider has keyboard focus.
function closeVolumePopupSoon(delay = 250) {
  clearTimeout(volumeCloseTimer);
  volumeCloseTimer = setTimeout(() => {
    const wrap = $('volume-wrap');
    if (volumeDragging || wrap.matches(':hover') || $('volume-slider').matches(':focus-visible')) return;
    wrap.classList.remove('open');
  }, delay);
}

// Briefly shows the slider as feedback for keyboard volume changes.
function flashVolumePopup() {
  openVolumePopup();
  closeVolumePopupSoon(1000);
}

function wireVolume() {
  const wrap = $('volume-wrap');
  const slider = $('volume-slider');
  const track = $('volume-track');
  const levelAt = (clientY) => {
    const rect = track.getBoundingClientRect();
    return (rect.bottom - clientY) / rect.height;
  };

  wrap.addEventListener('mouseenter', openVolumePopup);
  wrap.addEventListener('mouseleave', () => closeVolumePopupSoon());
  $('btn-volume').addEventListener('click', toggleMute);

  slider.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    volumeDragging = true;
    try {
      slider.setPointerCapture(e.pointerId); // keep dragging outside the box
    } catch {}
    setVolume(levelAt(e.clientY), { save: false });
  });
  slider.addEventListener('pointermove', (e) => {
    if (volumeDragging) setVolume(levelAt(e.clientY), { save: false });
  });
  const endDrag = () => {
    if (!volumeDragging) return;
    volumeDragging = false;
    setVolume(volume.level); // persist the final level
    closeVolumePopupSoon();
  };
  slider.addEventListener('pointerup', endDrag);
  slider.addEventListener('pointercancel', endDrag);

  slider.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    e.stopPropagation(); // the global Shift+Up/Down handler would step twice
    setVolume(volume.level + (e.key === 'ArrowUp' ? VOLUME_STEP : -VOLUME_STEP));
  });
  slider.addEventListener('focus', openVolumePopup);
  slider.addEventListener('blur', () => closeVolumePopupSoon());

  loadVolume();
}

/* ---------- Edit modal ---------- */

function openEditModal(path) {
  const track = trackByPath(path);
  if (!track) return;
  state.editingPath = path;
  state.editRating = track.rating || 0;
  const form = $('edit-form');
  form.title.value = track.title || '';
  form.artist.value = track.artist || '';
  form.album.value = track.album || '';
  form.year.value = track.year ?? '';
  form.bpm.value = track.bpm ?? '';
  form.key.value = track.key || '';
  form.label.value = track.label || '';
  form.url.value = track.url || '';
  form.importDate.value = track.importDate || '';
  form.comment.value = track.comment || '';
  starsHtmlInto($('edit-rating'), state.editRating, true);
  setEditCover(undefined);
  const fileEl = $('edit-file');
  fileEl.textContent = path;
  fileEl.title = path;
  $('edit-warning').classList.add('hidden');
  $('modal-backdrop').classList.remove('hidden');
  form.title.focus();
}

function closeEditModal() {
  state.editingPath = null;
  setEditCover(undefined); // with no track: frees a picked image and empties the box
  $('modal-backdrop').classList.add('hidden');
}

/* ----- Album art in the edit modal ----- */

const COVER_TYPES = ['image/jpeg', 'image/png'];

// Sets the pending album art (see state.editCover) and shows what the track
// will have after Save: the new image, none, or the art currently in the file.
function setEditCover(cover) {
  if (state.editCover) URL.revokeObjectURL(state.editCover.url);
  state.editCover = cover;
  const track = state.editingPath && trackByPath(state.editingPath);
  const src = cover ? cover.url : cover === undefined && track ? coverSrc(track) : null;
  const box = $('edit-cover');
  box.innerHTML = '';
  showingEditCover(false);
  if (!src) return;
  // The file's current art 404s when there is none; then the ♪ placeholder shows.
  const img = document.createElement('img');
  img.alt = '';
  img.addEventListener('load', () => img.isConnected && showingEditCover(true));
  img.addEventListener('error', () => img.remove());
  img.src = src;
  box.appendChild(img);
}

function showingEditCover(shown) {
  $('btn-cover-change').textContent = shown ? 'Replace' : 'Upload';
  $('btn-cover-remove').disabled = !shown;
}

function pickEditCover(file) {
  if (!COVER_TYPES.includes(file.type)) {
    showEditWarning('Album art must be a JPEG or PNG image');
    return;
  }
  $('edit-warning').classList.add('hidden');
  setEditCover({ blob: file, url: URL.createObjectURL(file) });
}

// First image file among dropped or pasted files, if any.
function imageFileOf(dataTransfer) {
  return [...((dataTransfer && dataTransfer.files) || [])].find((f) => f.type.startsWith('image/')) || null;
}

function wireEditCover() {
  const box = $('edit-cover');
  const input = $('edit-cover-file');
  const pick = () => input.click();
  box.addEventListener('click', pick);
  $('btn-cover-change').addEventListener('click', pick);
  $('btn-cover-remove').addEventListener('click', () => setEditCover(null));
  input.addEventListener('change', () => {
    const file = input.files[0];
    input.value = ''; // choosing the same file again still fires 'change'
    if (file) pickEditCover(file);
  });

  // A file dropped anywhere else would make the window navigate to it. Other
  // drags (column reordering) are left alone.
  const isFileDrag = (e) => e.dataTransfer && e.dataTransfer.types.includes('Files');
  document.addEventListener('dragover', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'none';
  });
  document.addEventListener('drop', (e) => {
    if (isFileDrag(e)) e.preventDefault();
  });
  box.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    box.classList.add('dragover');
  });
  box.addEventListener('dragleave', () => box.classList.remove('dragover'));
  box.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    box.classList.remove('dragover');
    const file = imageFileOf(e.dataTransfer);
    if (file) pickEditCover(file);
  });

  // Pasting an image (e.g. "Copy image" in a browser) while the dialog is
  // open sets it as the art; pasted text still goes into the focused field.
  document.addEventListener('paste', (e) => {
    if ($('modal-backdrop').classList.contains('hidden')) return;
    const file = imageFileOf(e.clipboardData);
    if (!file) return;
    e.preventDefault();
    pickEditCover(file);
  });
}

async function submitEdit(event) {
  event.preventDefault();
  const form = $('edit-form');
  const importDate = form.importDate.value.trim();
  // ISO 8601, from bare year down to a full timestamp.
  if (importDate && !/^\d{4}(-\d{2}(-\d{2})?)?([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(importDate)) {
    showEditWarning('Library Import Date must be an ISO 8601 date, e.g. 2026-07-08');
    return;
  }
  const tags = {
    title: form.title.value.trim(),
    artist: form.artist.value.trim(),
    album: form.album.value.trim(),
    year: form.year.value ? parseInt(form.year.value, 10) : null,
    bpm: form.bpm.value ? parseInt(form.bpm.value, 10) : null,
    key: form.key.value.trim(),
    label: form.label.value.trim(),
    url: form.url.value.trim(),
    importDate,
    comment: form.comment.value.trim(),
    rating: state.editRating || null,
  };
  if (state.editCover !== undefined) {
    tags.cover = state.editCover && { data: new Uint8Array(await state.editCover.blob.arrayBuffer()) };
  }
  const result = await window.api.saveTags(state.editingPath, tags);
  if (!result.ok) {
    showEditWarning(result.error);
    return;
  }
  mergeTracks([result.track]);
  if (result.warning) {
    showEditWarning(result.warning);
    render();
    return; // keep modal open so the warning is visible
  }
  closeEditModal();
  render();
}

function showEditWarning(message) {
  const el = $('edit-warning');
  el.textContent = message;
  el.classList.remove('hidden');
}

/* ---------- Rating (inline in table) ---------- */

async function setRating(path, rating) {
  const track = trackByPath(path);
  if (!track) return;
  const newRating = track.rating === rating ? null : rating; // click current rating to clear
  const result = await window.api.saveTags(path, { rating: newRating });
  if (result.ok) {
    mergeTracks([result.track]);
    render();
  }
}

/* ---------- Library actions ---------- */

function applyLibrary(lib) {
  state.byPath = new Map(lib.tracks.map((t) => [t.path, t]));
  state.tracks = lib.tracks;
  state.folders = lib.folders;
  // Forget tree state of folders no longer in the library.
  if (state.folder && !rootOf(state.folder)) state.folder = null;
  for (const p of tree.expanded) if (!rootOf(p)) tree.expanded.delete(p);
  for (const p of tree.children.keys()) if (!rootOf(p)) tree.children.delete(p);
  saveTreeState();
  renderTree();
  render();
}

// Adds a top-level folder (or, if it's inside one, just goes there).
async function addFolder() {
  const lib = await window.api.addFolder();
  applyLibrary(lib);
  if (lib.added) revealFolder(lib.added);
}

// Re-imports every folder with tracks in the library (new, changed and
// deleted files) and re-lists the open folders of the tree.
async function rescan() {
  const btn = $('btn-rescan');
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    applyLibrary(await window.api.rescan());
    for (const p of tree.children.keys()) if (!tree.expanded.has(p)) tree.children.delete(p);
    await Promise.all([...state.folders, ...tree.expanded].map((p) => loadChildren(p, { force: true })));
    if (state.folder) importFolder(state.folder);
  } finally {
    btn.disabled = false;
  }
}

// True if the path is inside the folder (not the folder itself).
function isInFolder(trackPath, folder) {
  const base = folder.replace(/[\\/]+$/, '');
  return trackPath.startsWith(base + '/') || trackPath.startsWith(base + '\\');
}

async function removeFolder(folder) {
  // Same rule as Library.removeFolder (lib/library.js): a track goes when
  // it's inside the folder and no other library folder covers it.
  const others = state.folders.filter((f) => f !== folder);
  const leaving = state.tracks.filter(
    (t) => isInFolder(t.path, folder) && !others.some((f) => isInFolder(t.path, f))
  );
  // Only formats with ID3v2 tags keep the rating in the file (Traktor's POPM
  // frame, see lib/library.js); for the rest it lives in the library.
  const ratingInFile = (t) => /\.(mp3|wav|aac)$/i.test(t.path);
  const rated = leaving.filter((t) => t.rating && !ratingInFile(t)).length;
  const count = leaving.length === 1 ? '1 track' : `${leaving.length} tracks`;
  let message =
    `Remove "${folderName(folder)}" from the library?\n\n${folder}\n\n` +
    `${count} will be removed from OpenTunes. The files on disk are not deleted.`;
  if (leaving.length) {
    // Everything else lives in the files' tags and comes back on re-adding.
    message +=
      '\n\n"Imported" dates, and ratings of tracks other than MP3, WAV and AAC files, are ' +
      'stored only in the library and are lost, even if you add the folder again later' +
      (rated ? ` (${rated} of these tracks ${rated === 1 ? 'has such a rating' : 'have such ratings'}).` : '.');
  }
  if (!window.confirm(message)) return;
  applyLibrary(await window.api.removeFolder(folder));
}

/* ---------- Events ---------- */

function wireEvents() {
  $('btn-add-folder').addEventListener('click', addFolder);
  $('btn-add-folder-empty').addEventListener('click', addFolder);
  $('btn-rescan').addEventListener('click', rescan);
  $('search').addEventListener('input', render);

  // Folder tree: click selects (and imports) a folder, the chevron or a
  // double-click expands it, × removes a top-level folder.
  $('nav-all').addEventListener('click', () => selectFolder(null));
  const folderTree = $('folder-tree');
  folderTree.addEventListener('click', (e) => {
    const row = e.target.closest('.tree-row');
    if (!row) return;
    const folder = row.dataset.path;
    if (e.target.closest('.folder-remove')) removeFolder(folder);
    else if (e.target.closest('.tree-toggle')) toggleFolder(folder);
    else selectFolder(folder);
  });
  folderTree.addEventListener('dblclick', (e) => {
    const row = e.target.closest('.tree-row');
    if (row && !e.target.closest('.tree-toggle, .folder-remove')) toggleFolder(row.dataset.path);
  });
  $('chk-subfolders').addEventListener('change', (e) => setRecursive(e.target.checked));

  // Column chooser: right-click the table header.
  $('tracks').tHead.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openColumnsMenu(e.clientX, e.clientY);
  });
  const outsideMenu = (e) => !$('columns-menu').contains(e.target);
  document.addEventListener('click', (e) => {
    if (outsideMenu(e)) closeColumnsMenu();
  });
  // A right-click anywhere else (e.g. a row's Edit Tags) closes it too.
  document.addEventListener('contextmenu', (e) => {
    if (outsideMenu(e) && !e.target.closest('thead')) closeColumnsMenu();
  });
  // Capture phase: the global shortcut handler ignores keys typed into the
  // menu's checkboxes.
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && !$('columns-menu').classList.contains('hidden')) {
        e.stopPropagation(); // don't also close the edit dialog or anything else
        closeColumnsMenu();
      }
    },
    true
  );
  // It's placed at the pointer, so it would float off once things move.
  $('table-container').addEventListener('scroll', closeColumnsMenu);
  window.addEventListener('resize', closeColumnsMenu);
  window.addEventListener('blur', closeColumnsMenu);

  $('btn-theme').addEventListener('click', () => setTheme(currentTheme() === 'dark' ? 'light' : 'dark'));
  setTheme(currentTheme(), { save: false }); // sync the toggle's tooltip

  $('btn-sidebar').addEventListener('click', () => setSidebarHidden(!sidebarHidden()));
  setSidebarHidden(sidebarHidden(), { save: false });

  const tbody = $('track-rows');
  tbody.addEventListener('click', (e) => {
    const star = e.target.closest('[data-star]');
    const row = e.target.closest('tr');
    if (!row) return;
    if (star) {
      setRating(row.dataset.path, parseInt(star.dataset.star, 10));
      return;
    }
    state.selectedPath = row.dataset.path;
    updateRowHighlights();
  });
  tbody.addEventListener('dblclick', (e) => {
    if (e.target.closest('[data-star]')) return;
    const row = e.target.closest('tr');
    if (row) playFromView(row.dataset.path);
  });
  tbody.addEventListener('contextmenu', (e) => {
    const row = e.target.closest('tr');
    if (!row) return;
    e.preventDefault(); // the edit dialog replaces the browser's context menu
    openEditModal(row.dataset.path);
  });

  // Player controls
  $('btn-play').addEventListener('click', togglePlay);
  $('btn-prev').addEventListener('click', () => stepTrack(-1));
  $('btn-next').addEventListener('click', () => stepTrack(1));
  $('btn-shuffle').addEventListener('click', () => setShuffle(!state.shuffle));
  setShuffle(localStorage.getItem(SHUFFLE_KEY) === '1');
  audio.addEventListener('play', updatePlayButton);
  audio.addEventListener('play', prefetchNextTrack);
  audio.addEventListener('pause', updatePlayButton);
  audio.addEventListener('ended', () => stepTrack(1));
  const updateTimes = () => {
    $('time-current').textContent = formatDuration(audio.currentTime);
    if (audio.duration) $('time-total').textContent = formatDuration(audio.duration);
    drawWaveform();
  };
  // Also shows the length of a restored (paused) track before it plays.
  audio.addEventListener('loadedmetadata', updateTimes);
  // Remember the position. Before metadata loads, currentTime is 0 and a
  // save would overwrite the position a restored track is about to seek to.
  const savePosition = () => {
    if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) saveNowPlaying();
  };
  audio.addEventListener('timeupdate', () => {
    updateTimes();
    if (Math.abs(audio.currentTime - nowPlayingSavedTime) >= 2) savePosition();
  });
  audio.addEventListener('pause', savePosition);
  audio.addEventListener('seeked', () => {
    drawWaveform();
    savePosition();
  });
  window.addEventListener('pagehide', savePosition);
  $('waveform').addEventListener('click', (e) => {
    if (!audio.duration) return;
    const rect = $('waveform').getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    audio.currentTime = ratio * audio.duration;
    drawWaveform();
  });
  window.addEventListener('resize', drawWaveform);
  wireVolume();
  wireMediaKeys();

  // Edit modal
  $('edit-form').addEventListener('submit', submitEdit);
  $('btn-cancel-edit').addEventListener('click', closeEditModal);
  $('modal-backdrop').addEventListener('click', (e) => {
    if (e.target === $('modal-backdrop')) closeEditModal();
  });
  $('edit-rating').addEventListener('click', (e) => {
    const star = e.target.closest('[data-star]');
    if (!star) return;
    const value = parseInt(star.dataset.star, 10);
    state.editRating = state.editRating === value ? 0 : value;
    starsHtmlInto($('edit-rating'), state.editRating, true);
  });
  wireEditCover();

  document.addEventListener('keydown', (e) => {
    // Typing in a text field (incl. the Comments textarea) must not trigger
    // shortcuts. Checkboxes don't count: like buttons, Space on a focused one
    // (e.g. "Include subfolders" after clicking it) plays/pauses.
    const typing = e.target.tagName === 'TEXTAREA' || (e.target.tagName === 'INPUT' && e.target.type !== 'checkbox');
    if (typing) {
      if (e.key === 'Escape' && !$('modal-backdrop').classList.contains('hidden')) closeEditModal();
      return;
    }
    const plain = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
    if (e.key === ' ') {
      e.preventDefault();
      togglePlay();
    } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key) && plain) {
      // We scroll the list ourselves; the browser's own (smooth) key
      // scrolling would fight that. While the edit dialog is open these keys
      // do nothing, rather than scrolling the list behind it.
      e.preventDefault();
      if (!$('modal-backdrop').classList.contains('hidden')) return;
      if (e.key === 'Home') selectIndex(0);
      else if (e.key === 'End') selectIndex(state.view.length - 1);
      else moveSelection(e.key === 'ArrowUp' ? -1 : 1);
    } else if (e.key === 'Enter' && plain) {
      // Plays the selected track, like a double-click. In the edit dialog
      // Enter keeps working on its buttons.
      if (!$('modal-backdrop').classList.contains('hidden')) return;
      // Like Space, this wins over a focused button, so Enter after clicking
      // e.g. Shuffle plays the selection instead of clicking Shuffle again.
      e.preventDefault();
      // Only a track that's visible in the (filtered) list.
      if (state.view.some((t) => t.path === state.selectedPath)) playFromView(state.selectedPath);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (!state.playingPath || !isFinite(audio.duration)) return;
      e.preventDefault();
      const delta = e.key === 'ArrowLeft' ? -5 : 5;
      audio.currentTime = Math.min(Math.max(audio.currentTime + delta, 0), audio.duration);
    } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && e.shiftKey) {
      e.preventDefault();
      setVolume(volume.level + (e.key === 'ArrowUp' ? VOLUME_STEP : -VOLUME_STEP));
      flashVolumePopup();
    } else if (e.key === 'm' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      toggleMute();
      flashVolumePopup();
    } else if (e.key === 's' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      setShuffle(!state.shuffle);
    } else if (e.key === 'Escape') {
      closeEditModal();
    }
  });

  // Progress of imports, and of the background caching that follows them.
  window.api.onScanProgress(({ phase, done, total }) => {
    const active = total > 0 && done < total;
    if (phase === 'import') $('import-status').textContent = active ? `Importing… ${done}/${total}` : '';
    if (phase === 'cache') $('cache-status').textContent = active ? `Caching… ${done}/${total}` : '';
  });

  // Tracks imported, changed or removed by an import (of this or, on the
  // web, another window). Re-render only if the table shows them.
  window.api.onLibraryUpdate(({ upserted = [], removed = [] }) => {
    mergeTracks(upserted, removed);
    const shown = (p) => inViewFolder(p);
    if (upserted.some((t) => shown(t.path)) || removed.some(shown)) scheduleRender();
    else renderSidebar();
  });
}

/* ---------- Init ---------- */

async function init() {
  loadVisibleColumns();
  loadColumnLayout();
  loadSort();
  const treeRestored = loadTreeState();
  wireEvents();
  drawWaveform();
  applyLibrary(await window.api.getLibrary());
  restoreNowPlaying();
  if (!treeRestored && state.folders.length) {
    // The folder tree is the default navigation: without a saved state, open
    // it at the first top-level folder rather than on All Tracks.
    revealFolder(state.folders[0]);
  } else {
    // Reopen the tree as it was left, and bring the shown folder up to date.
    for (const p of tree.expanded) loadChildren(p);
    if (state.folder) importFolder(state.folder);
  }
}

init();
