// Shared library engine used by both the Electron app (main.js) and the
// web server (web/server.js): folder scanning, tag parsing, tag writing,
// and persistence of library.json.
const path = require('path');
const fsp = require('fs/promises');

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

class Library {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'library.json');
    this.folders = [];
    this.tracks = {};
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
      if (underScanned && !seen.has(trackPath)) delete this.tracks[trackPath];
    }

    let done = 0;
    for (const file of files) {
      // Existing entries keep their (possibly user-edited) tags and import date.
      if (!this.tracks[file]) {
        const track = await parseTrack(mm, file);
        track.importedAt = new Date().toISOString();
        this.tracks[file] = track;
      }
      done += 1;
      if (onProgress && (done % 20 === 0 || done === files.length)) {
        onProgress({ done, total: files.length });
      }
    }
    await this.save();
  }

  async addFolder(folder, onProgress) {
    if (!this.folders.includes(folder)) this.folders.push(folder);
    await this.scanFolders([folder], onProgress);
  }

  async rescan(onProgress) {
    await this.scanFolders(this.folders, onProgress);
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
      if (Object.keys(fileTags).length) writeTagsToFile(filePath, fileTags);
    } catch (err) {
      warning = `Saved to library, but writing tags to the file failed: ${err.message}`;
    }
    await this.save();
    return { ok: true, track, warning };
  }
}

module.exports = { Library, AUDIO_EXTS };
