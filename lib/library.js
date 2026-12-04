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

// True if filePath lies inside folder. Path-based rather than string-prefix,
// so a trailing slash on the folder ("/music/") or a root folder still match.
function isUnder(filePath, folder) {
  const rel = path.relative(path.resolve(folder), filePath);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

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

// Track URL: preferred from the common mapping (vorbis WEBSITE, ID3 WOAR),
// with a fallback scan over the native ID3 URL frames other taggers write.
function extractUrl(meta) {
  const website = meta.common.website;
  const fromCommon = Array.isArray(website) ? website[0] : website;
  if (fromCommon) return fromCommon;
  const urlFrames = new Set(['WOAF', 'WOAS', 'WOAR', 'WCOM', 'WPUB']);
  for (const frames of Object.values(meta.native || {})) {
    for (const frame of frames) {
      if (urlFrames.has(frame.id) && typeof frame.value === 'string' && frame.value) return frame.value;
      if (frame.id === 'WXXX' && frame.value && frame.value.url) return frame.value.url;
    }
  }
  return '';
}

// A user-defined text tag, wherever the file format keeps it: an ID3v2 TXXX
// frame (music-metadata reports it as "TXXX:<NAME>"), a vorbis comment field
// ("<NAME>"), or an MP4/iTunes freeform atom ("----:com.apple.iTunes:<NAME>").
// The name is matched case-insensitively.
function extractUserText(meta, name) {
  const ids = new Set([`TXXX:${name}`, name, `----:com.apple.iTunes:${name}`].map((s) => s.toUpperCase()));
  for (const frames of Object.values(meta.native || {})) {
    for (const frame of frames) {
      if (ids.has(String(frame.id).toUpperCase()) && typeof frame.value === 'string') {
        return frame.value.trim();
      }
    }
  }
  return '';
}

// Library import date (IMPORT_DATE), an ISO 8601 date that OpenTunes can
// also write (see writeImportDateToFile).
function extractImportDate(meta) {
  return extractUserText(meta, 'IMPORT_DATE');
}

// Import date written by Traktor tooling (TRAKTOR_IMPORT_DATE, YYYY-MM-DD).
// Read-only: OpenTunes displays and sorts it but never writes it.
function extractTraktorImportDate(meta) {
  return extractUserText(meta, 'TRAKTOR_IMPORT_DATE');
}

// Star ratings live in an ID3v2 POPM frame owned by Traktor, on its 0..255
// scale of 51 per star (4 stars = 204/255, 0 = unrated). POPM frames of
// other players (e.g. Windows Media Player) are read as a fallback only.
const TRAKTOR_POPM_USER = 'traktor@native-instruments.de';
const POPM_PER_STAR = 51;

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
  const ratings = Array.isArray(c.rating) ? c.rating : [];
  const ratingTag = ratings.find((r) => r.source === TRAKTOR_POPM_USER) || ratings[0];
  if (ratingTag && typeof ratingTag.rating === 'number') {
    rating = Math.round(ratingTag.rating * 5);
  }
  // Comments are strings in some formats, { text } objects in ID3.
  let comment = '';
  if (Array.isArray(c.comment) && c.comment.length) {
    const first = c.comment[0];
    comment = (typeof first === 'string' ? first : first && first.text) || '';
  }
  // music-metadata maps only vorbis BPM and KEY. Also accept the names taglib
  // writes (see writeVorbisFields): TEMPO, in files OpenTunes saved before it
  // wrote BPM, and INITIALKEY, which Traktor and Mp3tag use too and which
  // taglib's MP4 key ("----:com.apple.iTunes:initialkey") resolves to.
  let bpm = typeof c.bpm === 'number' ? c.bpm : NaN;
  if (Number.isNaN(bpm) && meta) bpm = parseFloat(extractUserText(meta, 'TEMPO'));
  const key = c.key || (meta ? extractUserText(meta, 'INITIALKEY') : '');
  // Likewise the label: music-metadata maps the MP4 atom only when it is
  // spelled "----:com.apple.iTunes:LABEL"; also accept other spellings and
  // taglib's "----:com.apple.iTunes:publisher" (see writeMp4Fields).
  let label = (Array.isArray(c.label) && c.label[0]) || '';
  if (!label && meta) label = extractUserText(meta, 'LABEL') || extractUserText(meta, 'PUBLISHER');
  return {
    path: filePath,
    title: c.title || path.basename(filePath, path.extname(filePath)),
    artist: c.artist || (Array.isArray(c.artists) && c.artists[0]) || '',
    album: c.album || '',
    year,
    bpm: Number.isFinite(bpm) ? Math.round(bpm) : null,
    key,
    rating,
    comment,
    label,
    url: meta ? extractUrl(meta) : '',
    importDate: meta ? extractImportDate(meta) : '',
    traktorImportDate: meta ? extractTraktorImportDate(meta) : '',
    duration:
      meta && meta.format && typeof meta.format.duration === 'number'
        ? Math.round(meta.format.duration)
        : null,
  };
}

// There is no cross-format URL property in taglib; write the vorbis WEBSITE
// field or an ID3v2 WOAF (official audio file webpage) frame, matching where
// extractUrl() reads from. Files with neither tag type keep the URL in the
// library database only.
function writeUrlToFile(taglib, f, url) {
  const xiph = f.getTag(taglib.TagTypes.Xiph, false);
  if (xiph) {
    if (url) xiph.setFieldAsStrings('WEBSITE', url);
    else xiph.removeField('WEBSITE');
    return;
  }
  const id3 = f.getTag(taglib.TagTypes.Id3v2, false) || (url && f.getTag(taglib.TagTypes.Id3v2, true));
  if (!id3) return;
  id3.removeFrames(taglib.Id3v2FrameIdentifiers.WOAF);
  if (url) {
    const frame = taglib.Id3v2UrlLinkFrame.fromIdentity(taglib.Id3v2FrameIdentifiers.WOAF);
    frame.text = [url];
    id3.addFrame(frame);
  }
}

// Counterpart of extractImportDate(): vorbis IMPORT_DATE field, or an ID3v2
// TXXX "IMPORT_DATE" user text frame.
function writeImportDateToFile(taglib, f, value) {
  const xiph = f.getTag(taglib.TagTypes.Xiph, false);
  if (xiph) {
    if (value) xiph.setFieldAsStrings('IMPORT_DATE', value);
    else xiph.removeField('IMPORT_DATE');
    return;
  }
  const id3 = f.getTag(taglib.TagTypes.Id3v2, false) || (value && f.getTag(taglib.TagTypes.Id3v2, true));
  if (!id3) return;
  const frames = id3.getFramesByClassType(taglib.Id3v2FrameClassType.UserTextInformationFrame);
  const existing = taglib.Id3v2UserTextInformationFrame.findUserTextInformationFrame(frames, 'IMPORT_DATE');
  if (existing) id3.removeFrame(existing);
  if (value) {
    const frame = taglib.Id3v2UserTextInformationFrame.fromDescription('IMPORT_DATE');
    frame.text = [value];
    id3.addFrame(frame);
  }
}

// Counterpart of the rating read in parseTrack(): Traktor's POPM frame. When
// cleared, an existing frame is kept with rating 0 (Traktor's "unrated"), so
// its play counter survives. Vorbis-comment and MP4 files have no POPM; their
// rating stays in the library database only.
function writeRatingToFile(taglib, f, rating) {
  if (f.getTag(taglib.TagTypes.Xiph, false)) return;
  const stars = Number.isInteger(rating) ? Math.max(0, Math.min(5, rating)) : 0;
  const id3 = f.getTag(taglib.TagTypes.Id3v2, false) || (stars && f.getTag(taglib.TagTypes.Id3v2, true));
  if (!id3) return;
  const frames = id3.getFramesByClassType(taglib.Id3v2FrameClassType.PopularimeterFrame);
  let frame = taglib.Id3v2PopularimeterFrame.find(frames, TRAKTOR_POPM_USER);
  if (!frame) {
    if (!stars) return;
    frame = taglib.Id3v2PopularimeterFrame.fromUser(TRAKTOR_POPM_USER);
    frame.playCount = 0n; // Traktor always writes the counter
    id3.addFrame(frame);
  }
  frame.rating = stars * POPM_PER_STAR;
}

// Album art is accepted as JPEG or PNG only, the two formats that every tag
// format and player supports. The type is sniffed from the bytes rather than
// taken from the client.
const COVER_MAX_BYTES = 20 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function sniffImageType(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return 'image/png';
  return null;
}

// Sets the front cover, keeping the file's other pictures (back cover,
// booklet, ...). Removing (cover null) drops every picture: readCover() falls
// back to any picture when there is no front cover, so a leftover one would
// still show up as the track's art.
function writeCoverToFile(taglib, f, cover) {
  const { Picture, PictureType, ByteVector } = taglib;
  let pictures = [];
  if (cover) {
    const front = Picture.fromFullData(ByteVector.fromByteArray(cover.data), PictureType.FrontCover, cover.format, '');
    pictures = [front, ...f.tag.pictures.filter((p) => p.type !== PictureType.FrontCover)];
  }
  f.tag.pictures = pictures;
  // FLAC pictures live in their own metadata blocks, which is all f.tag
  // writes; f.tag.pictures falls back to the vorbis comment's
  // METADATA_BLOCK_PICTURE copies only when there are no blocks. Clear those
  // copies so an old cover can't linger there.
  if (f instanceof taglib.FlacFile) {
    const xiph = f.getTag(taglib.TagTypes.Xiph, false);
    if (xiph) xiph.pictures = [];
  }
}

// node-taglib-sharp (6.0.3) parses an ID3v2 UFID frame by splitting on every
// NUL and gives up unless that yields exactly two parts, leaving the owner
// unset. Rendering the tag on save then throws "Argument null: text was not
// provided", so no tag of such a file can be written. That hits every file
// whose UFID has an empty identifier (Beatport downloads) or a binary
// identifier containing a NUL. Per the ID3v2 spec the owner is the text up to
// the first NUL and the identifier is all bytes after it; parse it that way.
let taglibModule = null;
function loadTaglib() {
  if (taglibModule) return taglibModule;
  const taglib = require('node-taglib-sharp');
  const { ByteVector, StringType } = taglib;
  taglib.Id3v2UniqueFileIdentifierFrame.prototype.parseFields = function parseFields(data) {
    const delimiter = ByteVector.getTextDelimiter(StringType.Latin1);
    const end = data.find(delimiter);
    if (end === -1) {
      this._owner = data.toString(StringType.Latin1);
      this._identifier = ByteVector.empty();
    } else {
      this._owner = data.subarray(0, end).toString(StringType.Latin1);
      this._identifier = data.subarray(end + delimiter.length).toByteVector();
    }
  };
  taglibModule = taglib;
  return taglib;
}

// Vorbis comments (FLAC, Ogg, Opus) have no fixed field names, and for some
// fields taglib's generic f.tag picks other names than music-metadata (our
// reader) and most taggers. Runs after the f.tag writes and adjusts them:
// - BPM: taglib writes TEMPO; write BPM instead.
// - Key: taglib writes INITIALKEY (as Traktor and Mp3tag do); also write
//   KEY, which music-metadata and Picard read, so the two never disagree.
// - Label: taglib's publisher is ORGANIZATION; also write LABEL.
function writeVorbisFields(taglib, f, tags) {
  const xiph = f.getTag(taglib.TagTypes.Xiph, false);
  if (!xiph) return;
  const set = (field, value) => {
    if (value) xiph.setFieldAsStrings(field, String(value));
    else xiph.removeField(field);
  };
  if ('bpm' in tags) {
    set('BPM', tags.bpm);
    xiph.removeField('TEMPO');
  }
  if ('key' in tags) set('KEY', tags.key);
  if ('label' in tags) set('LABEL', tags.label);
}

// The MP4 counterpart: taglib's publisher is a "----:com.apple.iTunes:publisher"
// atom; also write "----:com.apple.iTunes:LABEL", which Mp3tag, Picard and
// music-metadata use. taglib matches the name case-insensitively, so this
// also replaces a "Label" atom another tool wrote.
function writeMp4Fields(taglib, f, tags) {
  const apple = f.getTag(taglib.TagTypes.Apple, false);
  if (!apple || !('label' in tags)) return;
  apple.setItunesStrings('com.apple.iTunes', 'LABEL', ...(tags.label ? [tags.label] : []));
}

function writeTagsToFile(filePath, tags) {
  const taglib = loadTaglib();
  const f = taglib.File.createFromPath(filePath);
  try {
    if ('title' in tags) f.tag.title = tags.title || undefined;
    if ('artist' in tags) f.tag.performers = tags.artist ? [tags.artist] : [];
    if ('album' in tags) f.tag.album = tags.album || undefined;
    if ('year' in tags) f.tag.year = tags.year || 0;
    if ('bpm' in tags) f.tag.beatsPerMinute = tags.bpm || 0;
    if ('key' in tags) f.tag.initialKey = tags.key || undefined;
    if ('comment' in tags) f.tag.comment = tags.comment || undefined;
    if ('label' in tags) f.tag.publisher = tags.label || undefined;
    writeVorbisFields(taglib, f, tags);
    writeMp4Fields(taglib, f, tags);
    if ('url' in tags) writeUrlToFile(taglib, f, tags.url || '');
    if ('importDate' in tags) writeImportDateToFile(taglib, f, tags.importDate || '');
    if ('rating' in tags) writeRatingToFile(taglib, f, tags.rating);
    if ('cover' in tags) writeCoverToFile(taglib, f, tags.cover);
    f.save();
  } finally {
    f.dispose();
  }
}

const COVER_CACHE_MAX = 100;

/* ----- Background waveform decoding -----
 * ffmpeg if it's installed; otherwise the decodePcm fallback a Library was
 * given (the desktop app passes Chromium's decoder, see main.js). Both decode
 * to the same PCM: mono, WAVEFORM_SAMPLE_RATE, signed 16-bit little-endian.
 */

const WAVEFORM_BUCKETS = 1000;
const WAVEFORM_SAMPLE_RATE = 16000;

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

// Resolves whether an ffmpeg executable can be started.
function ffmpegAvailable() {
  return new Promise((resolve) => {
    const ff = spawn('ffmpeg', ['-version'], { stdio: 'ignore' });
    ff.on('error', () => resolve(false)); // not on PATH
    ff.on('close', (code) => resolve(code === 0));
  });
}

// Resolves the file's PCM as a Buffer, or null if it failed.
function decodePcmViaFfmpeg(filePath) {
  return new Promise((resolve) => {
    const ff = spawn('ffmpeg', [
      '-v', 'error', '-i', filePath, '-map', '0:a:0',
      '-ac', '1', '-ar', String(WAVEFORM_SAMPLE_RATE), '-f', 's16le', '-',
    ]);
    const chunks = [];
    ff.stdout.on('data', (c) => chunks.push(c));
    ff.stderr.resume();
    ff.on('error', () => resolve(null));
    ff.on('close', (code) => resolve(code === 0 ? Buffer.concat(chunks) : null));
  });
}

class Library {
  // decodePcm(filePath), optional: decodes for waveforms when ffmpeg isn't
  // installed. Resolves PCM in the format above as a Buffer, or null.
  constructor(dataDir, { decodePcm = null } = {}) {
    this.dataDir = dataDir;
    this.decodePcm = decodePcm;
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
      const underScanned = folders.some((f) => isUnder(trackPath, f));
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
      } else {
        // One-time backfill of tag fields added after this entry was created;
        // fields the user has since edited (defined) are left alone.
        const track = this.tracks[file];
        const missing = ['comment', 'label', 'url', 'importDate', 'traktorImportDate'].filter(
          (k) => track[k] === undefined
        );
        if (missing.length) {
          const parsed = await parseTrack(mm, file);
          for (const k of missing) track[k] = parsed[k];
        }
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

  // Forgets a folder and its tracks. The audio files themselves are not
  // touched; library-only data of those tracks (rating, imported-at, cached
  // waveform) is dropped. Tracks that another library folder still covers
  // (nested or overlapping folders) stay.
  async removeFolder(folder) {
    if (!this.folders.includes(folder)) return;
    this.folders = this.folders.filter((f) => f !== folder);
    for (const trackPath of Object.keys(this.tracks)) {
      if (!isUnder(trackPath, folder)) continue;
      if (this.folders.some((f) => isUnder(trackPath, f))) continue;
      delete this.tracks[trackPath];
      this.coverCache.delete(trackPath);
      fsp.unlink(this.waveformFile(trackPath)).catch(() => {});
    }
    await this.save();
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
  // decoding a few files in parallel with ffmpeg, or else the decodePcm
  // fallback. Runs detached after each scan; if a scan happens mid-run, it
  // loops once more to pick up new files.
  async generateMissingWaveforms(onProgress) {
    if (this.waveformJobRunning) {
      this.waveformJobDirty = true;
      return;
    }
    this.waveformJobRunning = true;
    let decode = null; // picked once there is work to do
    try {
      do {
        this.waveformJobDirty = false;
        const pending = [];
        for (const file of Object.keys(this.tracks)) {
          if (!(await this.getWaveform(file))) pending.push(file);
        }
        const total = pending.length;
        if (!total) continue;
        if (!decode) {
          if (await ffmpegAvailable()) {
            decode = decodePcmViaFfmpeg;
          } else if (this.decodePcm) {
            decode = this.decodePcm;
            console.log('ffmpeg not found; decoding waveforms with the fallback decoder');
          } else {
            console.warn('ffmpeg not found; waveforms will be generated on first play instead');
            return;
          }
        }
        let done = 0;
        const worker = async () => {
          while (pending.length) {
            const file = pending.shift();
            let pcm = null;
            try {
              pcm = await decode(file);
            } catch {}
            const peaks = pcm && peaksFromPcm(pcm, WAVEFORM_BUCKETS);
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

  // tags.cover, if present, is the new album art as { data: Uint8Array }, or
  // null to remove it. It goes to the file only; the library keeps no copy.
  async saveTags(filePath, tags) {
    const track = this.tracks[filePath];
    if (!track) return { ok: false, error: 'Track not found in library' };
    if (tags.cover) {
      const { data } = tags.cover;
      if (!(data instanceof Uint8Array) || !data.length) return { ok: false, error: 'Invalid album art' };
      if (data.length > COVER_MAX_BYTES) return { ok: false, error: 'Album art is too large (max 20 MB)' };
      const format = sniffImageType(data);
      if (!format) return { ok: false, error: 'Album art must be a JPEG or PNG image' };
      tags = { ...tags, cover: { data, format } };
    }
    const allowed = ['title', 'artist', 'album', 'year', 'bpm', 'key', 'rating', 'comment', 'label', 'url', 'importDate'];
    for (const field of allowed) {
      if (field in tags) track[field] = tags[field];
    }
    let warning = null;
    try {
      if (Object.keys(tags).length) {
        writeTagsToFile(filePath, tags);
        await this.refreshWaveformMtime(filePath);
        try {
          track.fileModifiedAt = (await fsp.stat(filePath)).mtime.toISOString();
        } catch {}
      }
    } catch (err) {
      warning = `Saved to library, but writing tags to the file failed: ${err.message}`;
      if ('cover' in tags) warning += '. The album art was not changed.';
    }
    if ('cover' in tags) this.coverCache.delete(filePath);
    await this.save();
    return { ok: true, track, warning };
  }
}

module.exports = { Library, AUDIO_EXTS, WAVEFORM_SAMPLE_RATE };
