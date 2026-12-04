// SRT ayrıştırma ve üretme
function toSec(s) {
  const x = s.trim().split(/\s+/)[0].replace(',', '.');
  let m = x.match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
  if (m) return +m[1] * 3600 + +m[2] * 60 + parseFloat(m[3]);
  m = x.match(/^(\d+):(\d+(?:\.\d+)?)$/); // VTT: dd:ss.mmm
  if (m) return +m[1] * 60 + parseFloat(m[2]);
  return NaN;
}

// SRT ve WebVTT dosyalarını okur
export function parseSRT(text) {
  const cues = [];
  const blocks = text.replace(/\r/g, '').replace(/^﻿/, '').split(/\n\s*\n/);
  for (const b of blocks) {
    const lines = b.split('\n').filter((l) => l.trim() !== '');
    if (/^(NOTE(?:\s|$)|STYLE$|REGION$)/.test(lines[0]?.trim() || '')) continue;
    const ti = lines.findIndex((l) => l.includes('-->'));
    if (ti < 0) continue;
    const [a, z] = lines[ti].split('-->');
    const txt = lines.slice(ti + 1).join('\n').replace(/<[^>]+>/g, '').trim();
    if (!txt) continue;
    const start = toSec(a), end = toSec(z);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) cues.push({ start, end, text: txt });
  }
  return cues.sort((x, y) => x.start - y.start);
}

function exportable(cues) {
  return cues.filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && Math.round(c.end * 1000) > Math.round(Math.max(0, c.start) * 1000))
    .map((c) => ({ ...c, start: Math.max(0, c.start) }));
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
function fmt(t) {
  const ms = Math.round(t * 1000);
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

export function toSRT(cues) {
  return exportable(cues).map((c, i) => `${i + 1}\n${fmt(c.start)} --> ${fmt(c.end)}\n${c.text}\n`).join('\n');
}

export function toVTT(cues) {
  return 'WEBVTT\n\n' + exportable(cues).map((c) => `${fmt(c.start).replace(',', '.')} --> ${fmt(c.end).replace(',', '.')}\n${c.text}\n`).join('\n');
}
