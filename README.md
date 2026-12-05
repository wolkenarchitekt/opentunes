# OpenTunes

A music player for people who care about their tags. OpenTunes plays your
local files like any player, but treats **BPM, musical key, rating, label and
import dates** as first-class data: you can show them as columns, sort by them,
filter with a small query language and edit them, and the edits are written
back into the audio files in the fields DJ software such as Traktor reads.

It runs as an **Electron desktop app** or as a **web app** served from your
own machine or a Docker container, with the same interface in both.

![OpenTunes in use: scrolling the library, choosing columns, filtering by BPM and rating, editing tags and seeking in the waveform](docs/screenshots/demo.gif)

## What makes it different

- **More metadata than the usual player.** Besides title, artist, album and
  release year, OpenTunes shows BPM, key, a 5-star rating, record label,
  comments, a URL, your own import date, when the track entered the
  library, and the file's name, creation and modification times. Every one
  of them can be a column.
- **Browse your folders as a tree.** Your music folders appear as a tree in
  the sidebar. Selecting a folder shows its tracks (tick *Include
  subfolders* for everything below it) and imports them on the spot, so even
  a large collection opens right away. *All Tracks* lists everything
  imported so far.
- **Sort and filter on all of it.** Click a column header to sort. Type
  queries like `bpm:122-128 key:8a rating:>=4 imported:2026` into the
  search field to narrow the list down (see [Search](#search)).
- **Your choice of columns.** Right-click the table header to show or hide
  columns, drag headers to reorder them, drag their edges to resize them
  (Title takes up the remaining width; dragging its edge moves the border
  with the next column). The layout is remembered. The table
  is an [AG Grid](https://www.ag-grid.com/), which draws only the rows in
  view, so long lists scroll smoothly.
- **Tags go into the files, in the right places.** Edits are written with
  [node-taglib-sharp](https://github.com/benrr101/node-taglib-sharp). Ratings
  on MP3s go into Traktor's own `POPM` frame. BPM, key and label are written
  under the field names other taggers use, and OpenTunes also reads the
  alternative names other tools write (see [How tags are stored](#how-tags-are-stored)).
- **Album art editing.** Upload, drag in or paste a JPEG/PNG cover in the tag
  editor, or remove the embedded one.
- **A SoundCloud-style player.** Each track gets a waveform; click anywhere
  in it to jump to that position. Waveforms are computed once, in the
  background after a folder is imported, and cached.

| Search with filters | Tag editor with album art | Choose columns |
|---|---|---|
| ![Filtering by BPM range and rating](docs/screenshots/search.png) | ![Edit Tags dialog](docs/screenshots/edit-tags.png) | ![Column chooser opened from the table header](docs/screenshots/columns.png) |

## Installation

Requirements:

- [Node.js](https://nodejs.org/) with npm (the Docker image uses Node 24)
- [ffmpeg](https://ffmpeg.org/) (optional): computes waveforms faster. Without it
  the desktop app uses its built-in decoder, and the web app (outside Docker)
  computes them in the browser when a track is first played

```bash
git clone https://github.com/wolkenarchitekt/opentunes opentunes
cd opentunes
npm install
```

`npm install` also downloads Electron, which is only needed for the desktop app.

## Running

### Desktop app

```bash
npm start
```

On NixOS the Electron binary that npm downloads can't load its system
libraries; use the one from nixpkgs instead:

```bash
npm run start:nix
```

The app runs with Chromium's sandbox, which protects your system from bugs
triggered by the music files it reads. On some Linux systems Electron refuses
to start with *"The SUID sandbox helper binary was found, but is not configured
correctly"*. The proper fix is to give the helper the permissions it asks for:

```bash
sudo chown root:root node_modules/electron/dist/chrome-sandbox
sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
```

`npm run start:no-sandbox` starts without the sandbox instead.

Click **+** next to *Folders* in the sidebar and pick your music folder. It
appears in the folder tree, and selecting a folder or any of its subfolders
imports its tracks. Selecting it again picks up files added, changed or
removed since; **↻** does that for every folder you have opened.

### Web app

```bash
npm run web
```

Then open <http://localhost:8321>. **+** next to *Folders* asks for a folder path on
the machine running the server. Audio is streamed as-is, with range requests,
so seeking is instant.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8321` | HTTP port |
| `HOST` | `127.0.0.1` | Interface to listen on; `0.0.0.0` makes it reachable from other devices |
| `OPENTUNES_DATA_DIR` | `~/.config/OpenTunes` | Where the library and the waveform and cover caches are kept |

On Linux the default data directory is the same one the desktop app uses, so
both share one library.

The web server has **no authentication**, so by default it only accepts
connections from the same machine. If you set `HOST=0.0.0.0` to use it from
other devices, anyone who can reach the port can add any folder on that
machine to the library, play its audio files and rewrite their tags. Only do
that on a network you trust; the server prints a warning when it starts that way.

### Docker

The image contains the web app only:

```bash
docker build -t opentunes-web .
docker run -d --name opentunes -p 127.0.0.1:8321:8321 \
  -v opentunes-data:/data \
  -v ~/Music:/music:ro \
  opentunes-web
```

Inside the container the server listens on all interfaces; `-p 127.0.0.1:…`
keeps the published port local to the host. Use `-p 8321:8321` to reach it
from other devices, with the caveat above.

Then add `/music` as a folder in the UI. With the music mounted read-only
(`:ro`), tag edits are kept in the library but can't be written to the files;
drop `:ro` if you want them written. The image includes ffmpeg, which computes
the waveforms in the background as folders are imported and caches them in
`/data`.

### Task runner

[`Argcfile.sh`](Argcfile.sh) wraps the commands above for
[argc](https://github.com/sigoden/argc): `argc desktop`, `argc web --open`,
`argc docker build`, `argc docker run --music ~/Music [--rw]`, `argc docker logs`
and `argc docker stop`. `argc web` and `argc docker run` stay local unless you
add `--lan`.

## Using it

| Action | How |
|---|---|
| Browse folders | Click a folder in the sidebar to show (and import) its tracks; click its arrow or double-click it to open it |
| Include subfolders | Tick *Include subfolders* above the table to also show the tracks below the selected folder |
| Play a track | Double-click it, or select it and press Enter. Next / previous follow the list it was started from |
| Seek | Click in the waveform, or press ← / → for 5 seconds back / forward |
| Rate | Click a star in the Rating column; click the same star again to clear it |
| Edit tags and album art | Right-click a track |
| Sort | Click a column header; click again to reverse |
| Show / hide columns | Right-click the table header |
| Reorder / resize columns | Drag a header / drag its right edge. Title fills the remaining width; its edge moves the border with the next column |
| Remove a folder | Hover a top-level folder in the sidebar and click ×; the files on disk are not touched |
| Light / dark mode | Button at the top right. Starts dark |

### Keyboard shortcuts

| Key | Action |
|---|---|
| Space | Play / pause |
| ↑ / ↓ | Select previous / next track |
| Home / End | Select first / last track |
| Enter | Play the selected track |
| ← / → | Seek 5 seconds back / forward |
| Shift + ↑ / ↓ | Volume up / down |
| M | Mute |
| S | Shuffle on / off |
| Esc | Close the tag editor or the column menu |
| Media keys | Previous / next track |

OpenTunes remembers the selected track, the last track played and its
position (it comes back paused there), the sort order, the column layout,
shuffle, volume, theme, whether the sidebar is hidden, and which folders are
open and selected.

### Search

Words without a field name match title, artist, album, key, comments and
label; all words must match. Add `field:value` filters to narrow it down.
Everything is case-insensitive.

| Filter | Fields | Examples |
|---|---|---|
| Text (contains) | `title` `artist` `album` `key` `label` `comment` `filename` `url` | `artist:aurelia` `key:8a` `label:lumen` |
| Number | `bpm` `rating` `year` (alias `release`) | `bpm:124` `bpm:122-128` `rating:>=4` `year:<2020` |
| Date (ISO prefix) | `imported` (added to the library), `importdate`, `created`, `modified` | `imported:2026` `importdate:2026-07` `modified:2026-07-08` |

For example, `bpm:122-128 rating:>=4 key:8a` finds tracks rated four stars or
more between 122 and 128 BPM in key 8A.

## How tags are stored

OpenTunes keeps its library in `library.json` in its data directory (desktop
app on Linux: `~/.config/OpenTunes`; web app: `OPENTUNES_DATA_DIR`), with
cached waveforms in `waveforms/` and cover art in `covers/` next to it. When
you save in the tag editor,
the values go into the library and into the file:

| Field | MP3 (ID3v2) | FLAC, Ogg, Opus | M4A / MP4 |
|---|---|---|---|
| Title, artist, album, year, comments | standard frames | standard fields | standard atoms |
| BPM | `TBPM` | `BPM` | `tmpo` |
| Key | `TKEY` | `INITIALKEY` and `KEY` | `----:com.apple.iTunes:initialkey` |
| Rating | `POPM` by `traktor@native-instruments.de`, 51 per star (Traktor's scale); also in WAV and AAC files | library only | library only |
| Label | `TPUB` | `LABEL` and `ORGANIZATION` | `----:com.apple.iTunes:LABEL` and `publisher` |
| URL | `WOAF` | `WEBSITE` | library only |
| Library import date | `TXXX:IMPORT_DATE` | `IMPORT_DATE` | library only |
| Album art | front cover (`APIC`) | FLAC: `PICTURE` block; Ogg, Opus: `METADATA_BLOCK_PICTURE` | `covr` |

When reading tags, OpenTunes also accepts the alternative names other tools
write: `TEMPO` for BPM, `INITIALKEY` for key, and `publisher` or a
differently capitalised `Label` atom for the label.

- **Imported** (when the track entered the library) and the file's name and
  created/modified times are never stored in the file.
- OpenTunes keeps its own copy of the tags in the library. When a folder is
  imported again (by selecting it, or with ↻), files changed since, for
  example by another tagger, are read again. Values marked *library only*
  above are kept if the file has none, and so is the Imported date.

### Supported formats

Imported and taggable: `.mp3` `.flac` `.m4a` `.mp4` `.aac` `.ogg` `.opus`
`.wav` `.wma` `.aiff` `.aif`. Playback uses Chromium's decoders: MP3, FLAC,
AAC/M4A/MP4, Ogg Vorbis, Opus and WAV play. WMA and AIFF are listed but don't
play.

## Project layout

| Path | Contents |
|---|---|
| `main.js`, `preload.js` | Electron main process: IPC, the `cover://` protocol for album art, `window.api` for the page |
| `decoder-preload.js` | Hidden window that decodes waveforms with Electron's built-in decoder when ffmpeg isn't installed |
| `renderer/` | The UI shared by both variants (`index.html`, `renderer.js`, `styles.css`); the track table is [AG Grid Community](https://www.ag-grid.com/), loaded from `node_modules`; `api.js` provides `window.api` over HTTP in the browser |
| `lib/library.js` | Shared engine: folder browsing and importing, tag reading and writing, `library.json`, waveform and cover caches |
| `web/server.js` | Express server for the web app: REST API, audio streaming, cover art |
| `Dockerfile`, `Argcfile.sh` | Container image and task runner |

There is no test suite yet.

## License

[MIT](LICENSE)
