// npm ci; npx playwright install chromium; node lab/voice-browser.mjs
// Real Chromium microphone/AudioWorklet path; synthetic local model response for deterministic assertions.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep, extname } from 'node:path';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const tmp = await mkdtemp(join(tmpdir(), 'alpicut-voice-'));
const fixture = join(tmp, 'microphone.wav');
const rate = 48000, count = 5 * rate;
const wav = Buffer.alloc(44 + count * 2);
wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
wav.write('data', 36); wav.writeUInt32LE(count * 2, 40);
for (let i = 0; i < count; i++) wav.writeInt16LE(Math.round(6000 * Math.sin(i * 2 * Math.PI * 200 / rate)), 44 + i * 2);
await writeFile(fixture, wav);

const root = resolve('www');
const types = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.woff2': 'font/woff2' };
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const dest = resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
  try {
    if (!dest.startsWith(root + sep)) throw Error();
    const body = await readFile(dest);
    res.writeHead(200, { 'Content-Type': types[extname(dest)] || 'application/octet-stream' });
    res.end(body);
  } catch (_) { res.writeHead(404).end(); }
});
let browser;
try {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    `--use-file-for-fake-audio-capture=${fixture}`,
  ] });
  const context = await browser.newContext({ viewport: { width: 412, height: 840 }, isMobile: true, hasTouch: true });
  let workerLoads = 0;
  await context.route('**/js/asr-worker.js', (r) => {
    workerLoads++;
    return r.fulfill({ contentType: 'text/javascript', body: workerLoads === 1
      ? "self.onmessage = () => postMessage({ type: 'error', message: 'Test: model indirilemedi' });"
      : `self.onmessage = ({data}) => {
          if (data.language !== 'turkish' || !data.audio.length || data.audio.length > 24000)
            return postMessage({type:'error',message:'Kayıt yerine proje sesi gönderildi'});
          postMessage({type:'done',chunks:[{text:'Merhaba',timestamp:[0.15,0.45]}]});
        }` });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (...args) => {
      const stream = await original(...args);
      (window.voiceTestStreams ||= []).push(stream);
      if (window.voiceTestDelay) await new Promise((r) => setTimeout(r, 500));
      return stream;
    };
    const Original = window.AudioWorkletNode;
    window.AudioWorkletNode = class extends Original {
      constructor(...args) { super(...args); if (args[1] === 'alpicut-cap') window.voiceTestWorklet = true; }
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.locator('#newProject').click();
  await page.evaluate(async () => {
    const app = window.__alpicut;
    const { SUB_BASE } = await import('/js/presets.js');
    app.P.subs = { ...SUB_BASE, offset: 0.5, cues: [{ start: 9.5, end: 10.5, text: 'Eski satır' }] };
    app.commit();
    app.engine.seek(2);
    const { openMic } = await import('/js/recorder.js');
    openMic();
  });
  await page.getByRole('button', { name: 'Kaydet', exact: true }).click();
  await page.getByRole('button', { name: 'Kaydı bitir' }).waitFor();
  await page.waitForTimeout(940);
  await page.getByRole('button', { name: 'Kaydı bitir' }).click();
  await page.getByRole('button', { name: 'Projeye ekle' }).click();
  await page.getByText(/Kayıt eklendi; altyazı oluşturulamadı/).first().waitFor();
  let state = await page.evaluate(() => {
    const { P, engine } = window.__alpicut;
    const clip = P.audio[0];
    return { clip, count: P.audio.length, cues: P.subs.cues,
      type: engine.media.get(clip.mediaId).blob.type,
      micEnded: window.voiceTestStreams[0].getAudioTracks()[0].readyState,
      worklet: window.voiceTestWorklet };
  });
  assert.equal(state.count, 1); assert.equal(state.clip.start, 2); assert.equal(state.type, 'audio/wav');
  assert.ok(state.clip.out > 0.8 && state.clip.out < 1.5, JSON.stringify(state.clip));
  assert.equal(state.micEnded, 'ended'); assert.equal(state.worklet, true);
  assert.equal(state.cues.length, 1);
  await page.getByRole('button', { name: 'Altyazıyı tekrar dene' }).click();
  await page.getByText('Kayıt ve 1 altyazı satırı eklendi').waitFor();
  state = await page.evaluate(() => ({ count: window.__alpicut.P.audio.length, subs: window.__alpicut.P.subs }));
  assert.equal(state.count, 1);
  assert.equal(state.subs.offset, 0.5); assert.equal(state.subs.cues[1].text, 'Eski satır');
  assert.equal(state.subs.cues[0].text, 'Merhaba');
  assert.ok(Math.abs(state.subs.cues[0].start + state.subs.offset - 2.15) < 0.04, JSON.stringify(state.subs));
  await page.evaluate(async () => { window.voiceTestDelay = true; (await import('/js/recorder.js')).openMic(); });
  await page.getByRole('button', { name: 'Kaydet', exact: true }).click();
  await page.getByRole('button', { name: 'Kapat', exact: true }).first().click();
  await page.waitForFunction(() => window.voiceTestStreams?.[1]?.getAudioTracks()?.[0]?.readyState === 'ended');
  assert.deepEqual(errors, []);
  console.log('OK: WAV, worklet, microphone cleanup, ASR retry, clip-only input, cue timing, old cue preservation');
} finally {
  await browser?.close();
  server.close();
  await rm(tmp, { recursive: true, force: true });
}
