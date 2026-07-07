'use strict';

/* ---------- State ---------- */

const state = {
  tracks: [],
  folders: [],
  view: [], // filtered + sorted tracks currently shown
  sort: { column: 'artist', dir: 1 },
  visibleColumns: null, // Set of column ids
  selectedPath: null,
  playingPath: null,
  editingPath: null,
  editRating: 0,
};

const COLUMNS = [
  { id: 'cover', label: 'Cover', type: 'cover' },
  { id: 'title', label: 'Title', type: 'text', always: true },
  { id: 'artist', label: 'Artist', type: 'text' },
  { id: 'album', label: 'Album', type: 'text' },
  { id: 'year', label: 'Release', type: 'number' },
  { id: 'bpm', label: 'BPM', type: 'number' },
  { id: 'key', label: 'Key', type: 'text' },
  { id: 'rating', label: 'Rating', type: 'rating' },
  { id: 'importedAt', label: 'Imported', type: 'date' },
  { id: 'duration', label: 'Time', type: 'duration' },
];

const DEFAULT_VISIBLE = ['cover', 'title', 'artist', 'album', 'year', 'bpm', 'key', 'rating', 'importedAt', 'duration'];

// Versioned so saved column sets from before the cover column pick up the new default.
const COLUMNS_STORAGE_KEY = 'visibleColumns.v2';

const $ = (id) => document.getElementById(id);
const audio = new Audio();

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
  title: 'text', artist: 'text', album: 'text', key: 'text',
  bpm: 'number', rating: 'number', year: 'number', release: 'number',
  imported: 'imported',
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
      if (kind === 'imported') {
        // Matches the ISO date prefix: imported:2026 or imported:2026-07
        predicates.push((t) => (t.importedAt || '').startsWith(value));
        continue;
      }
    }
    freeWords.push(token);
  }
  if (freeWords.length) {
    predicates.push((t) => {
      const haystack = `${t.title} ${t.artist} ${t.album} ${t.key}`.toLowerCase();
      return freeWords.every((w) => haystack.includes(w));
    });
  }
  return predicates;
}

/* ---------- Sorting ---------- */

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
  return COLUMNS.filter((c) => c.always || state.visibleColumns.has(c.id));
}

function renderHeader() {
  const row = $('header-row');
  row.innerHTML = '';
  for (const col of visibleColumnDefs()) {
    const th = document.createElement('th');
    th.classList.add(`col-${col.id}`);
    if (col.type === 'cover') {
      // Artwork column: no label, not sortable.
      row.appendChild(th);
      continue;
    }
    if (['number', 'duration'].includes(col.type)) th.classList.add('num');
    let label = col.label;
    if (state.sort.column === col.id) {
      th.classList.add('sorted');
      label += state.sort.dir === 1 ? ' ▲' : ' ▼';
    }
    th.textContent = label;
    th.addEventListener('click', () => {
      if (state.sort.column === col.id) state.sort.dir *= -1;
      else state.sort = { column: col.id, dir: 1 };
      render();
    });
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
          const img = document.createElement('img');
          img.loading = 'lazy';
          img.alt = '';
          // Tracks without embedded art 404; drop the img so the ♪ placeholder shows.
          img.addEventListener('error', () => img.remove());
          img.src = window.api.coverUrl(track.path);
          box.appendChild(img);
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
  $('empty-state').classList.toggle('hidden', state.tracks.length > 0);
}

function renderSidebar() {
  const n = state.tracks.length;
  $('track-count').textContent = n === 1 ? '1 track' : `${n} tracks`;
  const list = $('folder-list');
  list.innerHTML = '';
  for (const folder of state.folders) {
    const div = document.createElement('div');
    div.className = 'folder-entry';
    div.title = folder;
    div.textContent = folder.split(/[\\/]/).pop() || folder;
    list.appendChild(div);
  }
}

function render() {
  const predicates = parseQuery($('search').value);
  state.view = state.tracks.filter((t) => predicates.every((p) => p(t)));
  state.view.sort(compareTracks);
  renderHeader();
  renderRows();
  renderSidebar();
}

// Updates selection/playing classes without rebuilding the table, so the row
// nodes survive between the two clicks of a double-click.
function updateRowHighlights() {
  for (const tr of $('track-rows').children) {
    tr.classList.toggle('selected', tr.dataset.path === state.selectedPath);
    tr.classList.toggle('playing', tr.dataset.path === state.playingPath);
  }
}

/* ---------- Playback ---------- */

function trackByPath(path) {
  return state.tracks.find((t) => t.path === path) || null;
}

// Swaps the player-bar artwork; on a 404 (no embedded art) the img is
// removed so the ♪ placeholder of .cover-box shows.
function setNowPlayingCover(path) {
  const box = $('np-cover');
  box.innerHTML = '';
  const img = document.createElement('img');
  img.alt = '';
  img.addEventListener('error', () => img.remove());
  img.src = window.api.coverUrl(path);
  box.appendChild(img);
}

function playTrack(path) {
  const track = trackByPath(path);
  if (!track) return;
  state.playingPath = path;
  state.selectedPath = path;
  audio.src = window.api.audioUrl(path);
  audio.play().catch(() => {});
  prefetchNextTrack();
  setNowPlayingCover(path);
  $('np-title').textContent = track.title;
  $('np-artist').textContent = track.artist || ' ';
  loadWaveform(path);
  updateRowHighlights();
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

function drawWaveform() {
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
    ctx.fillStyle = played ? '#ff5500' : '#bbbbbb';
    ctx.fillRect(x, topHeight - barH, barWidth, barH);
    // SoundCloud-style lighter reflection below the baseline
    ctx.fillStyle = played ? '#ffb399' : '#e0e0e0';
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
  const index = state.view.findIndex((t) => t.path === state.playingPath);
  const next = index === -1 ? null : state.view[index + 1];
  if (!next || next.path === prefetchedPath) return;
  prefetchedPath = next.path;
  fetch(window.api.audioUrl(next.path)).then((r) => r.arrayBuffer()).catch(() => {});
}

function stepTrack(offset) {
  if (!state.playingPath || !state.view.length) return;
  const index = state.view.findIndex((t) => t.path === state.playingPath);
  const next = index === -1 ? 0 : index + offset;
  if (next < 0 || next >= state.view.length) return;
  playTrack(state.view[next].path);
}

function togglePlay() {
  if (!audio.src) {
    if (state.view.length) playTrack((state.selectedPath && trackByPath(state.selectedPath)) ? state.selectedPath : state.view[0].path);
    return;
  }
  if (audio.paused) audio.play().catch(() => {});
  else audio.pause();
}

function updatePlayButton() {
  $('btn-play').innerHTML = audio.paused ? '&#9654;' : '&#10074;&#10074;';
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
  starsHtmlInto($('edit-rating'), state.editRating, true);
  const fileEl = $('edit-file');
  fileEl.textContent = path;
  fileEl.title = path;
  $('edit-warning').classList.add('hidden');
  $('modal-backdrop').classList.remove('hidden');
  form.title.focus();
}

function closeEditModal() {
  state.editingPath = null;
  $('modal-backdrop').classList.add('hidden');
}

async function submitEdit(event) {
  event.preventDefault();
  const form = $('edit-form');
  const tags = {
    title: form.title.value.trim(),
    artist: form.artist.value.trim(),
    album: form.album.value.trim(),
    year: form.year.value ? parseInt(form.year.value, 10) : null,
    bpm: form.bpm.value ? parseInt(form.bpm.value, 10) : null,
    key: form.key.value.trim(),
    rating: state.editRating || null,
  };
  const result = await window.api.saveTags(state.editingPath, tags);
  if (!result.ok) {
    showEditWarning(result.error);
    return;
  }
  const index = state.tracks.findIndex((t) => t.path === state.editingPath);
  if (index !== -1) state.tracks[index] = result.track;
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
    const index = state.tracks.findIndex((t) => t.path === path);
    if (index !== -1) state.tracks[index] = result.track;
    render();
  }
}

/* ---------- Library actions ---------- */

function applyLibrary(lib) {
  state.tracks = lib.tracks;
  state.folders = lib.folders;
  render();
}

async function addFolder() {
  $('scan-status').textContent = '';
  applyLibrary(await window.api.addFolder());
  $('scan-status').textContent = '';
}

async function rescan() {
  applyLibrary(await window.api.rescan());
  $('scan-status').textContent = '';
}

/* ---------- Events ---------- */

function wireEvents() {
  $('btn-add-folder').addEventListener('click', addFolder);
  $('btn-add-folder-empty').addEventListener('click', addFolder);
  $('btn-rescan').addEventListener('click', rescan);
  $('search').addEventListener('input', render);

  $('btn-columns').addEventListener('click', (e) => {
    e.stopPropagation();
    $('columns-menu').classList.toggle('hidden');
  });
  document.addEventListener('click', (e) => {
    if (!$('columns-wrap').contains(e.target)) $('columns-menu').classList.add('hidden');
  });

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
    if (row) playTrack(row.dataset.path);
  });
  tbody.addEventListener('contextmenu', (e) => {
    const row = e.target.closest('tr');
    if (row) openEditModal(row.dataset.path);
  });

  // Player controls
  $('btn-play').addEventListener('click', togglePlay);
  $('btn-prev').addEventListener('click', () => stepTrack(-1));
  $('btn-next').addEventListener('click', () => stepTrack(1));
  audio.addEventListener('play', updatePlayButton);
  audio.addEventListener('pause', updatePlayButton);
  audio.addEventListener('ended', () => stepTrack(1));
  audio.addEventListener('timeupdate', () => {
    $('time-current').textContent = formatDuration(audio.currentTime);
    if (audio.duration) $('time-total').textContent = formatDuration(audio.duration);
    drawWaveform();
  });
  audio.addEventListener('seeked', drawWaveform);
  $('waveform').addEventListener('click', (e) => {
    if (!audio.duration) return;
    const rect = $('waveform').getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    audio.currentTime = ratio * audio.duration;
    drawWaveform();
  });
  window.addEventListener('resize', drawWaveform);
  $('volume').addEventListener('input', () => {
    audio.volume = $('volume').value / 100;
  });
  audio.volume = 0.8;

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

  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT') {
      if (e.key === 'Escape' && !$('modal-backdrop').classList.contains('hidden')) closeEditModal();
      return;
    }
    if (e.key === ' ') {
      e.preventDefault();
      togglePlay();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (!state.playingPath || !isFinite(audio.duration)) return;
      e.preventDefault();
      const delta = e.key === 'ArrowLeft' ? -5 : 5;
      audio.currentTime = Math.min(Math.max(audio.currentTime + delta, 0), audio.duration);
    } else if (e.key === 'Escape') {
      closeEditModal();
    }
  });

  window.api.onScanProgress(({ phase, done, total }) => {
    if (phase === 'waveforms') {
      // Runs in the background after the scan; clear the status when done.
      $('scan-status').textContent = done === total ? '' : `Waveforms… ${done}/${total}`;
    } else {
      $('scan-status').textContent = `Scanning… ${done}/${total}`;
    }
  });
}

/* ---------- Init ---------- */

async function init() {
  loadVisibleColumns();
  buildColumnsMenu();
  wireEvents();
  drawWaveform();
  applyLibrary(await window.api.getLibrary());
}

init();
