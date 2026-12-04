'use strict';

// Preload of the hidden waveform decoder window (see main.js), used when
// ffmpeg isn't installed. It decodes with Chromium's own audio decoder, the
// one that plays the tracks, and returns what lib/library.js gets from ffmpeg:
// mono 16-bit PCM at the requested sample rate. The window has no page; all
// the work happens here.
const { ipcRenderer } = require('electron');

ipcRenderer.on('decoder:decode', async (_event, id, data, sampleRate) => {
  let pcm = null;
  try {
    const whole = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength;
    const bytes = whole ? data.buffer : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    // decodeAudioData resamples to the context's rate; the length is unused.
    const audio = await new OfflineAudioContext(1, 1, sampleRate).decodeAudioData(bytes);
    const channels = [];
    for (let c = 0; c < audio.numberOfChannels; c++) channels.push(audio.getChannelData(c));
    // Average the channels, as ffmpeg's -ac 1 does.
    pcm = new Int16Array(audio.length);
    for (let i = 0; i < audio.length; i++) {
      let sum = 0;
      for (const ch of channels) sum += ch[i];
      pcm[i] = Math.max(-1, Math.min(1, sum / channels.length)) * 32767;
    }
  } catch {
    pcm = null; // a format Chromium can't decode (AIFF, ALAC, WMA) or a broken file
  }
  ipcRenderer.send('decoder:result', id, pcm);
});
