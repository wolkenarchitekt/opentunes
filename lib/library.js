// Shared library engine used by both the Electron app (main.js) and the
// web server (web/server.js): folder scanning, tag parsing, tag writing,
// and persistence of library.json.
const path = require('path');
const fsp = require('fs/promises');
const crypto = require('crypto');
const { spawn } = require('child_process');

const AUDIO_EXTS = new Set([
  '.mp3', '.flac', '.m4a', '.mp4', '.aac', '.ogg', '.opus', '.wav', '.wma', '.aiff', '.aif',
]);

async function collectAudioFiles(dir, out) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectAudioFiles(full, out);
    } else if (entry.isFile() && AUDIO_EXTS.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
}

async function parseTrack(mm, filePath) {
  let meta = null;
  try {
    meta = await mm.parseFile(filePath, { duration: true });
  } catch {
    // unreadable tags: fall back to filename only
  }
  const c = (meta && meta.common) || {};
  let year = c.year || null;
  if (!year && c.date) {
    const n = parseInt(c.date, 10);
    if (!Number.isNaN(n)) year = n;
  }
  let rating = null;
  if (Array.isArray(c.rating) && c.rating.length && typeof c.rating[0].rating === 'number') {
    rating = Math.round(c.rating[0].rating * 5);
  }
  return {
    path: filePath,
    title: c.title || path.basename(filePath, path.extname(filePath)),
    artist: c.artist || (Array.isArray(c.artists) && c.artists[0]) || '',
    album: c.album || '',
    year,
    bpm: typeof c.bpm === 'number' ? Math.round(c.bpm) : null,
    key: c.key || '',
    rating,
    duration:
      meta && meta.format && typeof meta.format.duration === 'number'
        ? Math.round(meta.format.duration)
        : null,
  };
}

function writeTagsToFile(filePath, tags) {
  const { File } = require('node-taglib-sharp');
  const f = File.createFromPath(filePath);
  try {
    if ('title' in tags) f.tag.title = tags.title || undefined;
    if ('artist' in tags) f.tag.performers = tags.artist ? [tags.artist] : [];
    if ('album' in tags) f.tag.album = tags.album || undefined;
    if ('year' in tags) f.tag.year = tags.year || 0;
    if ('bpm' in tags) f.tag.beatsPerMinute = tags.bpm || 0;
    if ('key' in tags) f.tag.initialKey = tags.key || undefined;
    f.save();
  } finally {
    f.dispose();
  }
}

const COVER_CACHE_MAX = 100;

/* ----- Server-side waveform decoding (ffmpeg) ----- */

const WAVEFORM_BUCKETS = 1000;

function peaksFromPcm(pcm, buckets) {
  const samples = Math.floor(pcm.length / 2);
  if (!samples) return null;
  const peaks = new Array(buckets).fill(0);
  const perBucket = Math.max(1, Math.floor(samples / buckets));
  for (let i = 0; i < samples; i++) {
    const v = Math.abs(pcm.readInt16LE(i * 2)) / 32768;
    const b = Math.min(buckets - 1, Math.floor(i / perBucket));
    if (v > peaks[b]) peaks[b] = v;
  }
  let max = 0;
  for (const p of peaks) if (p > max) max = p;
  if (max > 0) for (let i = 0; i < buckets; i++) peaks[i] /= max;
  return peaks;
}

// Decodes to mono 16 kHz PCM and computes per-bucket peaks (0..1).
// Resolves false if ffmpeg is not installed, null if this file failed.
function decodePeaksViaFfmpeg(filePath, buckets) {
  return new Promise((resolve) => {
    const ff = spawn('ffmpeg', [
      '-v', 'error', '-i', filePath, '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 's16le', '-',
    ]);
    const chunks = [];
    ff.stdout.on('data', (c) => chunks.push(c));
    ff.stderr.resume();
    ff.on('error', () => resolve(false)); // spawn failed: ffmpeg missing
    ff.on('close', (code) => {
      if (code !== 0) return resolve(null);
      resolve(peaksFromPcm(Buffer.concat(chunks), buckets));
    });
  });
}

class Library {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'library.json');
    this.folders = [];
    this.tracks = {};
    this.coverCache = new Map(); // path -> { mtimeMs, cover: { data, format } | null }
  }

  async load() {
    try {
      const parsed = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      this.folders = Array.isArray(parsed.folders) ? parsed.folders : [];
      this.tracks = parsed.tracks && typeof parsed.tracks === 'object' ? parsed.tracks : {};
    } catch {
      this.folders = [];
      this.tracks = {};
    }
  }

  async save() {
    await fsp.mkdir(this.dataDir, { recursive: true });
    await fsp.writeFile(this.file, JSON.stringify({ folders: this.folders, tracks: this.tracks }, null, 2));
  }

  state() {
    return { folders: this.folders, tracks: Object.values(this.tracks) };
  }

  has(filePath) {
    return Boolean(this.tracks[filePath]);
  }

  async scanFolders(folders, onProgress) {
    const mm = await import('music-metadata');
    const files = [];
    for (const folder of folders) {
      await collectAudioFiles(folder, files);
    }
    const seen = new Set(files);

    // Drop tracks whose files disappeared (only those under the scanned folders).
    for (const trackPath of Object.keys(this.tracks)) {
      const underScanned = folders.some((f) => trackPath.startsWith(f + path.sep));
      if (underScanned && !seen.has(trackPath)) {
        delete this.tracks[trackPath];
        fsp.unlink(this.waveformFile(trackPath)).catch(() => {});
      }
    }

    let done = 0;
    for (const file of files) {
      // Existing entries keep their (possibly user-edited) tags and import date.
      if (!this.tracks[file]) {
        const track = await parseTrack(mm, file);
        track.importedAt = new Date().toISOString();
        this.tracks[file] = track;
      }
      // File-level metadata is refreshed on every scan (mtime moves over time,
      // and entries from before these fields existed get backfilled).
      try {
        const st = await fsp.stat(file);
        const track = this.tracks[file];
        track.filename = path.basename(file);
        track.fileCreatedAt = st.birthtimeMs > 0 ? st.birthtime.toISOString() : null;
        track.fileModifiedAt = st.mtime.toISOString();
      } catch {}
      done += 1;
      if (onProgress && (done % 20 === 0 || done === files.length)) {
        onProgress({ phase: 'scan', done, total: files.length });
      }
    }
    await this.save();
    // Pre-generate waveforms in the background; the scan itself returns now.
    this.generateMissingWaveforms(onProgress).catch(() => {});
  }

  async addFolder(folder, onProgress) {
    if (!this.folders.includes(folder)) this.folders.push(folder);
    await this.scanFolders([folder], onProgress);
  }

  async rescan(onProgress) {
    await this.scanFolders(this.folders, onProgress);
  }

  /* ----- Waveform peaks cache -----
   * Peaks are computed by the renderer (Web Audio) and persisted here so a
   * track's waveform appears instantly on every later play, on any client.
   * One small JSON file per track, invalidated by file mtime. */

  waveformFile(filePath) {
    const hash = crypto.createHash('sha1').update(filePath).digest('hex');
    return path.join(this.dataDir, 'waveforms', `${hash}.json`);
  }

  // Returns peaks as an array of numbers in 0..1, or null if not cached.
  async getWaveform(filePath) {
    if (!this.has(filePath)) return null;
    try {
      const stored = JSON.parse(await fsp.readFile(this.waveformFile(filePath), 'utf8'));
      const { mtimeMs } = await fsp.stat(filePath);
      if (stored.mtimeMs !== mtimeMs || !Array.isArray(stored.peaks)) return null;
      return stored.peaks.map((v) => v / 255);
    } catch {
      return null;
    }
  }

  async saveWaveform(filePath, peaks) {
    if (!this.has(filePath)) return { ok: false, error: 'Track not found in library' };
    if (!Array.isArray(peaks) || !peaks.length || peaks.length > 4000) {
      return { ok: false, error: 'Invalid peaks' };
    }
    // Quantize to one byte per bucket; plenty for a 2px-bar display.
    const quantized = peaks.map((v) => Math.max(0, Math.min(255, Math.round((Number(v) || 0) * 255))));
    let mtimeMs;
    try {
      ({ mtimeMs } = await fsp.stat(filePath));
    } catch {
      return { ok: false, error: 'File not readable' };
    }
    await fsp.mkdir(path.join(this.dataDir, 'waveforms'), { recursive: true });
    await fsp.writeFile(this.waveformFile(filePath), JSON.stringify({ mtimeMs, peaks: quantized }));
    return { ok: true };
  }

  // Fills the waveform cache for every track that doesn't have one yet,
  // decoding with ffmpeg (a few files in parallel). Runs detached after each
  // scan; if a scan happens mid-run, it loops once more to pick up new files.
  async generateMissingWaveforms(onProgress) {
    if (this.waveformJobRunning) {
      this.waveformJobDirty = true;
      return;
    }
    this.waveformJobRunning = true;
    try {
      do {
        this.waveformJobDirty = false;
        const pending = [];
        for (const file of Object.keys(this.tracks)) {
          if (!(await this.getWaveform(file))) pending.push(file);
        }
        const total = pending.length;
        if (!total) continue;
        let done = 0;
        let ffmpegMissing = false;
        const worker = async () => {
          while (pending.length && !ffmpegMissing) {
            const file = pending.shift();
            const peaks = await decodePeaksViaFfmpeg(file, WAVEFORM_BUCKETS);
            if (peaks === false) {
              ffmpegMissing = true;
              console.warn('ffmpeg not found; waveforms will be generated on first play instead');
              return;
            }
            if (peaks) await this.saveWaveform(file, peaks);
            done += 1;
            if (onProgress) onProgress({ phase: 'waveforms', done, total });
          }
        };
        await Promise.all([worker(), worker(), worker()]);
      } while (this.waveformJobDirty);
    } finally {
      this.waveformJobRunning = false;
    }
  }

  // Tag writes rewrite the audio file; the waveform itself is unchanged, so
  // keep the cache entry valid by updating its stored mtime.
  async refreshWaveformMtime(filePath) {
    try {
      const wf = this.waveformFile(filePath);
      const stored = JSON.parse(await fsp.readFile(wf, 'utf8'));
      stored.mtimeMs = (await fsp.stat(filePath)).mtimeMs;
      await fsp.writeFile(wf, JSON.stringify(stored));
    } catch {}
  }

  // Embedded cover art, read on demand: { data: Buffer, format: mime } or null.
  async readCover(filePath) {
    if (!this.has(filePath)) return null;
    let mtimeMs = 0;
    try {
      mtimeMs = (await fsp.stat(filePath)).mtimeMs;
    } catch {
      return null;
    }
    const cached = this.coverCache.get(filePath);
    if (cached && cached.mtimeMs === mtimeMs) return cached.cover;

    const mm = await import('music-metadata');
    let cover = null;
    try {
      const meta = await mm.parseFile(filePath);
      const picture = mm.selectCover(meta.common.picture);
      if (picture) cover = { data: Buffer.from(picture.data), format: picture.format };
    } catch {}

    if (this.coverCache.size >= COVER_CACHE_MAX) {
      this.coverCache.delete(this.coverCache.keys().next().value);
    }
    this.coverCache.set(filePath, { mtimeMs, cover });
    return cover;
  }

  async saveTags(filePath, tags) {
    const track = this.tracks[filePath];
    if (!track) return { ok: false, error: 'Track not found in library' };
    const allowed = ['title', 'artist', 'album', 'year', 'bpm', 'key', 'rating'];
    for (const field of allowed) {
      if (field in tags) track[field] = tags[field];
    }
    let warning = null;
    try {
      // Rating has no portable file tag here; it lives in the library database.
      const { rating, ...fileTags } = tags;
      if (Object.keys(fileTags).length) {
        writeTagsToFile(filePath, fileTags);
        await this.refreshWaveformMtime(filePath);
        try {
          track.fileModifiedAt = (await fsp.stat(filePath)).mtime.toISOString();
        } catch {}
      }
    } catch (err) {
      warning = `Saved to library, but writing tags to the file failed: ${err.message}`;
    }
    await this.save();
    return { ok: true, track, warning };
  }
}

module.exports = { Library, AUDIO_EXTS };
