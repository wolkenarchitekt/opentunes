// Shared library engine used by both the Electron app (main.js) and the
// web server (web/server.js): folder browsing and importing, tag parsing,
// tag writing, the waveform and cover art caches, and persistence of
// library.json.
//
// Folders are imported lazily. The library's top-level folders (this.folders)
// are the roots of the folder tree; a folder's audio files are read into the
// library when it is browsed (importDir), and its tracks are then queued for
// background caching of waveforms and cover art.
//
// Events: 'update' { upserted: [track], removed: [path] } as tracks change,
// and 'progress' { phase: 'import' | 'cache', done, total }.
const path = require('path');
const fsp = require('fs/promises');
const crypto = require('crypto');
const EventEmitter = require('events');
const { spawn } = require('child_process');

const AUDIO_EXTS = new Set([
  '.mp3', '.flac', '.m4a', '.mp4', '.aac', '.ogg', '.opus', '.wav', '.wma', '.aiff', '.aif',
]);

// Tag fields added after the first version; entries created before them get
// the values filled in once.
const BACKFILL_FIELDS = ['comment', 'label', 'url', 'importDate'];

// Fields some formats can't hold, so they are kept in the library only (see
// "How tags are stored" in the README): the rating outside ID3v2, the URL
// and the import date in MP4. Re-reading a changed file keeps the library's
// value when the file has none.
const LIBRARY_ONLY_FIELDS = ['rating', 'url', 'importDate'];

const PARSE_CONCURRENCY = 4; // tag parses per import
const CACHE_WORKERS = 3; // parallel waveform/cover jobs
const PROGRESS_INTERVAL_MS = 200;

const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// True if filePath lies inside folder. Path-based rather than string-prefix,
// so a trailing slash on the folder ("/music/") or a root folder still match.
function isUnder(filePath, folder) {
  const rel = path.relative(path.resolve(folder), filePath);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isWithin(p, folder) {
  return p === path.resolve(folder) || isUnder(p, folder);
}

// Runs fn over items with at most `limit` calls in flight; results keep order.
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Collects the audio files in dir (and, if recursive, in its subfolders) into
// out.files. Hidden entries and symlinks are skipped. Folders that can't be
// read go to out.failed, so their tracks aren't mistaken for deleted ones.
// Returns the error if dir itself can't be read, else null.
async function collectAudioFiles(dir, recursive, out) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    out.failed.push(dir);
    return err;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive) await collectAudioFiles(full, true, out);
    } else if (entry.isFile() && AUDIO_EXTS.has(path.extname(entry.name).toLowerCase())) {
      out.files.push(full);
    }
  }
  return null;
}

async function hasSubfolders(dir) {
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    return entries.some((e) => e.isDirectory() && !e.name.startsWith('.'));
  } catch {
    return false;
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

// Star ratings live in an ID3v2 POPM frame owned by Traktor, on its 0..255
// scale of 51 per star (4 stars = 204/255, 0 = unrated). POPM frames of
// other players (e.g. Windows Media Player) are read as a fallback only.
const TRAKTOR_POPM_USER = 'traktor@native-instruments.de';
const POPM_PER_STAR = 51;

// Parses a file's tags into a library entry, plus its embedded cover picture
// (from the same parse, so importing reads each file once).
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
  const track = {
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
    duration:
      meta && meta.format && typeof meta.format.duration === 'number'
        ? Math.round(meta.format.duration)
        : null,
  };
  const picture = meta ? mm.selectCover(c.picture) || null : undefined;
  return { track, picture };
}

// The embedded cover picture: { data, format }, null if the file has none,
// or undefined if the file couldn't be parsed (so nothing is cached).
async function extractPicture(filePath) {
  const mm = await import('music-metadata');
  try {
    const meta = await mm.parseFile(filePath);
    return mm.selectCover(meta.common.picture) || null;
  } catch {
    return undefined;
  }
}

const IMAGE_EXTS = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp',
};

// The image type from its first bytes; tags often carry a sloppy MIME type
// ("jpg", "image/jpg", "PNG") or none at all.
function imageFormat(data, tagged) {
  if (data[0] === 0xff && data[1] === 0xd8) return 'image/jpeg';
  if (data[0] === 0x89 && data.toString('latin1', 1, 4) === 'PNG') return 'image/png';
  if (data.toString('latin1', 0, 3) === 'GIF') return 'image/gif';
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (data[0] === 0x42 && data[1] === 0x4d) return 'image/bmp';
  let format = String(tagged || '').toLowerCase().trim();
  if (!format.includes('/')) format = `image/${format}`;
  return format === 'image/jpg' ? 'image/jpeg' : format;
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

let tmpCounter = 0;

class Library extends EventEmitter {
  // decodePcm(filePath), optional: decodes for waveforms when ffmpeg isn't
  // installed. Resolves PCM in the format above as a Buffer, or null.
  constructor(dataDir, { decodePcm = null } = {}) {
    super();
    this.dataDir = dataDir;
    this.decodePcm = decodePcm;
    this.file = path.join(dataDir, 'library.json');
    this.coverDir = path.join(dataDir, 'covers');
    this.folders = []; // top-level folders: the roots of the folder tree
    this.tracks = {};
    this.imports = new Map(); // in-flight importDir() jobs, by scope
    this.parses = new Map(); // in-flight tag parses by file, shared by overlapping imports
    this.artJobs = new Map(); // in-flight cover extractions by file
    this.saveChain = Promise.resolve();
    this.saveTimer = null;
    this.progress = {
      import: { done: 0, total: 0, sentAt: 0, timer: null },
      cache: { done: 0, total: 0, sentAt: 0, timer: null },
    };
    this.cacheQueue = []; // track paths awaiting waveform/cover caching, next first
    this.cacheWorkers = 0;
    this.decoderChoice = null; // see waveformDecoder()
  }

  async load() {
    try {
      const parsed = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      const folders = Array.isArray(parsed.folders) ? parsed.folders.filter((f) => typeof f === 'string') : [];
      this.folders = [...new Set(folders.map((f) => path.resolve(f)))];
      this.tracks = parsed.tracks && typeof parsed.tracks === 'object' ? parsed.tracks : {};
    } catch {
      this.folders = [];
      this.tracks = {};
    }
  }

  // Writes library.json. Writes are serialized (concurrent imports each
  // save) and atomic, so a crash mid-write can't truncate the library.
  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const write = async () => {
      await fsp.mkdir(this.dataDir, { recursive: true });
      const tmp = `${this.file}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify({ folders: this.folders, tracks: this.tracks }, null, 2));
      await fsp.rename(tmp, this.file);
    };
    this.saveChain = this.saveChain.then(write, write);
    return this.saveChain;
  }

  // Coalesces many small changes (cache bookkeeping) into one write.
  saveSoon() {
    if (!this.saveTimer) this.saveTimer = setTimeout(() => this.save().catch(() => {}), 2000);
  }

  state() {
    return { folders: this.folders, tracks: Object.values(this.tracks) };
  }

  has(filePath) {
    return Boolean(this.tracks[filePath]);
  }

  // The top-level folder containing p (the innermost, if they nest), or null.
  rootOf(p) {
    let best = null;
    for (const f of this.folders) {
      if (isWithin(p, f) && (!best || f.length > best.length)) best = f;
    }
    return best;
  }

  // A top-level folder counts as available if it can be listed and isn't
  // empty: an unmounted drive's mount point is typically an empty folder.
  async rootAvailable(p) {
    const root = this.rootOf(p);
    if (!root) return false;
    try {
      return (await fsp.readdir(root)).length > 0;
    } catch {
      return false;
    }
  }

  /* ----- Folders ----- */

  // Adds a top-level folder to the tree. Nothing is scanned yet: folders are
  // imported as they are browsed. A folder inside an existing top-level
  // folder isn't added (the tree already reaches it); one that contains
  // existing top-level folders replaces them. Returns the folder's path.
  async addFolder(folder) {
    const dir = path.resolve(folder);
    if (!this.rootOf(dir)) {
      this.folders = this.folders.filter((f) => !isUnder(f, dir));
      this.folders.push(dir);
      await this.save();
    }
    return dir;
  }

  // Forgets a top-level folder and its tracks. The audio files themselves are
  // not touched; library-only data of those tracks (rating, imported-at,
  // cached waveform and cover) is dropped. Tracks that another top-level
  // folder still covers (nested or overlapping folders) stay.
  async removeFolder(folder) {
    const dir = path.resolve(folder);
    if (!this.folders.includes(dir)) return;
    this.folders = this.folders.filter((f) => f !== dir);
    for (const trackPath of Object.keys(this.tracks)) {
      if (!isUnder(trackPath, dir)) continue;
      if (this.folders.some((f) => isUnder(trackPath, f))) continue;
      this.forgetTrack(trackPath);
    }
    this.cacheQueue = this.cacheQueue.filter((p) => this.tracks[p]);
    await this.save();
    this.pruneCovers().catch(() => {});
  }

  // Subfolders of a folder inside the library's top-level folders, for the
  // folder tree: { ok, dirs: [{ name, path, hasChildren }] } or { ok: false, error }.
  async listDir(dir) {
    if (typeof dir !== 'string') return { ok: false, error: 'Expected a folder path' };
    dir = path.resolve(dir);
    if (!this.rootOf(dir)) return { ok: false, error: `Not inside a library folder: ${dir}` };
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      return { ok: false, error: `Cannot read folder: ${err.message}` };
    }
    const names = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort(nameCollator.compare);
    const dirs = await mapLimit(names, 16, async (name) => {
      const full = path.join(dir, name);
      return { name, path: full, hasChildren: await hasSubfolders(full) };
    });
    return { ok: true, dirs };
  }

  /* ----- Importing ----- */

  // Brings the library up to date with a folder's audio files (and its
  // subfolders', if recursive): new files are added, changed ones re-read,
  // deleted ones dropped. Resolves to { ok, dir, recursive, tracks, removed }
  // with all tracks in that scope. Tracks also stream out as 'update' events
  // while the import runs. Calls for a scope already being imported share
  // that import.
  importDir(dir, { recursive = false } = {}) {
    if (typeof dir !== 'string') return Promise.resolve({ ok: false, error: 'Expected a folder path' });
    dir = path.resolve(dir);
    if (!this.rootOf(dir)) {
      return Promise.resolve({ ok: false, error: `Not inside a library folder: ${dir}` });
    }
    const key = `${recursive ? 'r' : 'd'}:${dir}`;
    if (!this.imports.has(key)) {
      const job = this.runImport(dir, recursive).finally(() => this.imports.delete(key));
      this.imports.set(key, job);
    }
    return this.imports.get(key);
  }

  async runImport(dir, recursive) {
    const scan = { files: [], failed: [] };
    const err = await collectAudioFiles(dir, recursive, scan);
    if (err) {
      // A folder that is gone (deleted or renamed) imports as empty, so its
      // tracks leave the library, but only while its top-level folder is
      // there: an unmounted drive must not wipe ratings and import dates.
      if (err.code !== 'ENOENT' || !(await this.rootAvailable(dir))) {
        return { ok: false, error: `Cannot read folder: ${err.message}` };
      }
      scan.failed = [];
    }

    const seen = new Set(scan.files);
    const inScope = recursive ? (p) => isUnder(p, dir) : (p) => path.dirname(p) === dir;
    const unreadable = (p) => scan.failed.some((f) => isUnder(p, f));
    const removed = Object.keys(this.tracks).filter((p) => inScope(p) && !seen.has(p) && !unreadable(p));
    for (const p of removed) this.forgetTrack(p);
    if (removed.length) this.emit('update', { upserted: [], removed });

    const mm = await import('music-metadata');
    const stats = this.progress.import;
    stats.total += scan.files.length;
    this.reportProgress('import');
    const mtimes = new Map();
    let changed = removed.length > 0;
    let batch = [];
    let flushedAt = Date.now();
    const flush = () => {
      if (batch.length) this.emit('update', { upserted: batch, removed: [] });
      batch = [];
      flushedAt = Date.now();
    };
    await mapLimit(scan.files, PARSE_CONCURRENCY, async (file) => {
      try {
        const result = await this.refreshTrack(mm, file);
        if (result) {
          mtimes.set(file, result.mtimeMs);
          if (result.changed) {
            changed = true;
            batch.push(this.tracks[file]);
          }
        }
      } finally {
        stats.done += 1;
        this.reportProgress('import');
      }
      if (batch.length >= 100 || Date.now() - flushedAt >= 500) flush();
    });
    flush();
    if (changed) await this.save();
    if (removed.length) this.pruneCovers().catch(() => {});
    this.enqueueCache(await this.filterUncached(scan.files, mtimes));
    const tracks = scan.files.map((f) => this.tracks[f]).filter(Boolean);
    return { ok: true, dir, recursive, tracks, removed };
  }

  // Brings one file's library entry up to date. New files are parsed; known
  // ones are parsed again only if the file changed since (e.g. retagged in
  // another app), keeping the imported-at date and library-only values.
  // Returns { changed, mtimeMs }, or null if the file can't be read.
  async refreshTrack(mm, file) {
    let st;
    try {
      st = await fsp.stat(file);
    } catch {
      return null;
    }
    const modifiedAt = st.mtime.toISOString();
    let track = this.tracks[file];
    let changed = false;
    if (!track || track.fileModifiedAt !== modifiedAt) {
      const { track: parsed, picture } = await this.parseOnce(mm, file);
      const art = await this.storeCover(picture, st.mtimeMs).catch(() => undefined);
      const existing = this.tracks[file]; // re-read: a tag edit may have landed meanwhile
      parsed.importedAt = (existing && existing.importedAt) || new Date().toISOString();
      if (existing) {
        for (const k of LIBRARY_ONLY_FIELDS) {
          if ((parsed[k] == null || parsed[k] === '') && existing[k] != null) parsed[k] = existing[k];
        }
      }
      if (art) parsed.art = art;
      track = parsed;
      this.tracks[file] = track;
      changed = true;
    } else {
      const missing = BACKFILL_FIELDS.filter((k) => track[k] === undefined);
      if (missing.length) {
        const { track: parsed } = await this.parseOnce(mm, file);
        for (const k of missing) track[k] = parsed[k];
        changed = true;
      }
    }
    const fileFields = {
      filename: path.basename(file),
      fileCreatedAt: st.birthtimeMs > 0 ? st.birthtime.toISOString() : null,
      fileModifiedAt: modifiedAt,
    };
    for (const [k, v] of Object.entries(fileFields)) {
      if (track[k] !== v) {
        track[k] = v;
        changed = true;
      }
    }
    return { changed, mtimeMs: st.mtimeMs };
  }

  parseOnce(mm, file) {
    if (!this.parses.has(file)) {
      this.parses.set(file, parseTrack(mm, file).finally(() => this.parses.delete(file)));
    }
    return this.parses.get(file);
  }

  // Re-imports every folder that has tracks in the library: picks up new,
  // changed and deleted files there, and caches whatever is missing.
  // New folders are found by browsing the tree.
  async rescan() {
    const dirs = [...new Set(Object.keys(this.tracks).map((p) => path.dirname(p)))];
    await mapLimit(dirs, 2, (dir) => this.importDir(dir));
  }

  forgetTrack(trackPath) {
    delete this.tracks[trackPath];
    fsp.unlink(this.waveformFile(trackPath)).catch(() => {});
  }

  /* ----- Background caching (waveforms, cover art) ----- */

  // The files whose cover or waveform cache is missing or stale.
  // mtimes: file -> mtimeMs, as just read by the import.
  async filterUncached(files, mtimes) {
    const decode = await this.waveformDecoder();
    const flags = await mapLimit(files, 16, async (file) => {
      const track = this.tracks[file];
      const mtimeMs = mtimes.get(file);
      if (!track || mtimeMs === undefined) return false;
      if (!track.art || track.art.mtimeMs !== mtimeMs) return true;
      if (!decode) return false;
      return !(await this.readWaveformFile(file, mtimeMs));
    });
    return files.filter((_, i) => flags[i]);
  }

  // Queues tracks for caching ahead of those already waiting, so the folder
  // browsed last gets its waveforms first.
  enqueueCache(files) {
    if (!files.length) return;
    const fresh = new Set(files);
    this.cacheQueue = [...files, ...this.cacheQueue.filter((f) => !fresh.has(f))];
    const stats = this.progress.cache;
    // Each running worker holds one track that is neither queued nor done.
    stats.total = stats.done + this.cacheWorkers + this.cacheQueue.length;
    this.reportProgress('cache');
    while (this.cacheWorkers < CACHE_WORKERS && this.cacheQueue.length) this.runCacheWorker();
  }

  async runCacheWorker() {
    this.cacheWorkers += 1;
    try {
      while (this.cacheQueue.length) {
        const file = this.cacheQueue.shift();
        try {
          await this.cacheTrack(file);
        } catch {}
        this.progress.cache.done += 1;
        this.reportProgress('cache');
      }
    } finally {
      this.cacheWorkers -= 1;
    }
  }

  async cacheTrack(file) {
    if (!this.tracks[file]) return; // removed meanwhile
    await this.ensureArt(file);
    const decode = await this.waveformDecoder();
    if (!decode || (await this.getWaveform(file))) return;
    let pcm = null;
    try {
      pcm = await decode(file);
    } catch {}
    const peaks = pcm && peaksFromPcm(pcm, WAVEFORM_BUCKETS);
    if (peaks && this.tracks[file]) await this.saveWaveform(file, peaks);
  }

  // The decoder for background waveforms, picked once: ffmpeg if it's
  // installed, else the decodePcm fallback, else none (the renderer then
  // computes a track's waveform when it is first played).
  waveformDecoder() {
    if (!this.decoderChoice) {
      this.decoderChoice = ffmpegAvailable().then((ok) => {
        if (ok) return decodePcmViaFfmpeg;
        if (this.decodePcm) {
          console.log('ffmpeg not found; decoding waveforms with the fallback decoder');
          return this.decodePcm;
        }
        console.warn('ffmpeg not found; waveforms will be generated on first play instead');
        return null;
      });
    }
    return this.decoderChoice;
  }

  // Emits 'progress' for a phase at most every PROGRESS_INTERVAL_MS, and
  // always once it completes. Counters are shared by concurrent imports and
  // reset when all of them are done.
  reportProgress(phase) {
    const p = this.progress[phase];
    clearTimeout(p.timer);
    p.timer = null;
    const send = () => {
      p.timer = null;
      p.sentAt = Date.now();
      this.emit('progress', { phase, done: p.done, total: p.total });
      if (p.done >= p.total) {
        p.done = 0;
        p.total = 0;
      }
    };
    const wait = PROGRESS_INTERVAL_MS - (Date.now() - p.sentAt);
    if (p.done >= p.total || wait <= 0) send();
    else p.timer = setTimeout(send, wait);
  }

  /* ----- Waveform peaks cache -----
   * Peaks come from background caching (ffmpeg or the decodePcm fallback) or,
   * without either, from the renderer (Web Audio, on first play), and are
   * persisted here so a track's
   * waveform appears instantly on every later play, on any client.
   * One small JSON file per track, invalidated by file mtime. */

  waveformFile(filePath) {
    const hash = crypto.createHash('sha1').update(filePath).digest('hex');
    return path.join(this.dataDir, 'waveforms', `${hash}.json`);
  }

  async readWaveformFile(filePath, mtimeMs) {
    try {
      const stored = JSON.parse(await fsp.readFile(this.waveformFile(filePath), 'utf8'));
      if (stored.mtimeMs !== mtimeMs || !Array.isArray(stored.peaks)) return null;
      return stored.peaks;
    } catch {
      return null;
    }
  }

  // Returns peaks as an array of numbers in 0..1, or null if not cached.
  async getWaveform(filePath) {
    if (!this.has(filePath)) return null;
    let mtimeMs;
    try {
      ({ mtimeMs } = await fsp.stat(filePath));
    } catch {
      return null;
    }
    const peaks = await this.readWaveformFile(filePath, mtimeMs);
    return peaks && peaks.map((v) => v / 255);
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

  // Tag writes rewrite the audio file; the waveform itself is unchanged, so
  // keep the cache entry valid by updating its stored mtime.
  async refreshWaveformMtime(filePath, mtimeMs) {
    try {
      const wf = this.waveformFile(filePath);
      const stored = JSON.parse(await fsp.readFile(wf, 'utf8'));
      stored.mtimeMs = mtimeMs;
      await fsp.writeFile(wf, JSON.stringify(stored));
    } catch {}
  }

  /* ----- Cover art cache -----
   * Embedded pictures are extracted once and stored in covers/, named by a
   * hash of the image, so tracks of one album share a file. A track's entry
   * keeps art = { mtimeMs, file, format } (file null: no picture), valid
   * while the audio file's mtime matches. */

  async storeCover(picture, mtimeMs) {
    if (picture === undefined) return undefined; // parse failed: try again later
    if (!picture) return { mtimeMs, file: null };
    const data = Buffer.from(picture.data);
    const format = imageFormat(data, picture.format);
    const hash = crypto.createHash('sha1').update(data).digest('hex');
    const file = `${hash}.${IMAGE_EXTS[format] || 'img'}`;
    const full = path.join(this.coverDir, file);
    try {
      await fsp.access(full);
    } catch {
      await fsp.mkdir(this.coverDir, { recursive: true });
      const tmp = `${full}.${process.pid}.${++tmpCounter}.tmp`;
      await fsp.writeFile(tmp, data);
      await fsp.rename(tmp, full);
    }
    return { mtimeMs, file, format };
  }

  // The track's art entry, extracted anew if missing or stale.
  async ensureArt(filePath) {
    let mtimeMs;
    try {
      mtimeMs = (await fsp.stat(filePath)).mtimeMs;
    } catch {
      return null;
    }
    const track = this.tracks[filePath];
    if (!track) return null;
    if (track.art && track.art.mtimeMs === mtimeMs) return track.art;
    if (!this.artJobs.has(filePath)) {
      const job = (async () => {
        const art = await this.storeCover(await extractPicture(filePath), mtimeMs).catch(() => undefined);
        const current = this.tracks[filePath];
        if (art && current) {
          current.art = art;
          this.saveSoon();
        }
        return art || null;
      })().finally(() => this.artJobs.delete(filePath));
      this.artJobs.set(filePath, job);
    }
    return this.artJobs.get(filePath);
  }

  // Embedded cover art: { data: Buffer, format: mime } or null.
  async readCover(filePath) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.has(filePath)) return null;
      const art = await this.ensureArt(filePath);
      if (!art || !art.file) return null;
      try {
        return { data: await fsp.readFile(path.join(this.coverDir, art.file)), format: art.format };
      } catch {
        // The cached image is gone (covers/ cleared): extract it again.
        const track = this.tracks[filePath];
        if (track) delete track.art;
      }
    }
    return null;
  }

  // Deletes cached images no track refers to any more.
  async pruneCovers() {
    let names;
    try {
      names = await fsp.readdir(this.coverDir);
    } catch {
      return;
    }
    const used = new Set();
    for (const t of Object.values(this.tracks)) if (t.art && t.art.file) used.add(t.art.file);
    const unused = names.filter((n) => !n.endsWith('.tmp') && !used.has(n));
    await Promise.all(unused.map((n) => fsp.unlink(path.join(this.coverDir, n)).catch(() => {})));
  }

  /* ----- Tag editing ----- */

  // tags.cover, if present, is the new album art as { data: Uint8Array }, or
  // null to remove it. It is written to the file, and the cover cache is
  // updated to match.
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
        try {
          const st = await fsp.stat(filePath);
          // Recording the new mtime keeps the next import from re-reading
          // the file. Tag writes leave the audio as it was, so the cached
          // waveform stays valid; the cached cover too, unless it changed.
          track.fileModifiedAt = st.mtime.toISOString();
          await this.refreshWaveformMtime(filePath, st.mtimeMs);
          if ('cover' in tags) {
            const art = await this.storeCover(tags.cover, st.mtimeMs).catch(() => undefined);
            if (art) track.art = art;
            else delete track.art; // extracted again on next request
            this.pruneCovers().catch(() => {});
          } else if (track.art) {
            track.art.mtimeMs = st.mtimeMs;
          }
        } catch {}
      }
    } catch (err) {
      warning = `Saved to library, but writing tags to the file failed: ${err.message}`;
      if ('cover' in tags) warning += '. The album art was not changed.';
    }
    await this.save();
    return { ok: true, track, warning };
  }
}

module.exports = { Library, AUDIO_EXTS, WAVEFORM_SAMPLE_RATE };
