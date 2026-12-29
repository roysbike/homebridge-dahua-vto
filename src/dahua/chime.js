"use strict";

const fs = require("fs");
const path = require("path");

const DEFAULT_CHIME = path.join(__dirname, "..", "audio", "DoorBell_Christmas.wav");

/**
 * Read a G.711 A-law WAV (mono, 8 kHz) and return the raw payload.
 * The VTO speaker path accepts those bytes as-is via audio.cgi postAudio.
 */
function loadAlawWav(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("not a WAV file");
  }

  let offset = 12;
  let format = null;
  let channels = null;
  let sampleRate = null;
  let payload = null;

  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > buf.length) {
      break;
    }
    if (id === "fmt ") {
      format = buf.readUInt16LE(start);
      channels = buf.readUInt16LE(start + 2);
      sampleRate = buf.readUInt32LE(start + 4);
    } else if (id === "data") {
      payload = buf.subarray(start, end);
    }
    offset = end + (size % 2);
  }

  if (format !== 6) {
    throw new Error(`WAV must be G.711 A-law (format 6), got ${format}`);
  }
  if (channels !== 1 || sampleRate !== 8000) {
    throw new Error(`WAV must be mono 8000 Hz, got ${channels} ch ${sampleRate} Hz`);
  }
  if (!payload || !payload.length) {
    throw new Error("WAV has no audio data");
  }
  return payload;
}

function resolveChimePath(customPath) {
  const candidate = String(customPath || "").trim();
  return candidate || DEFAULT_CHIME;
}

module.exports = {
  DEFAULT_CHIME,
  loadAlawWav,
  resolveChimePath,
};
