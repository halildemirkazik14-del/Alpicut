import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const read = (name) => readFile(new URL(`../www/js/${name}`, import.meta.url), 'utf8');
const { mergeVoiceCues } = await import('data:text/javascript,' + encodeURIComponent(await read('voice-cues.js')));

test('worklet batches PCM and flushes the exact boundary before mark and stop', async () => {
  let Mic;
  const messages = [];
  class AudioWorkletProcessor {
    port = { postMessage: (m, transfer = []) => messages.push(structuredClone(m, { transfer })) };
  }
  vm.runInNewContext(await read('mic-worklet.js'), { AudioWorkletProcessor, registerProcessor: (_, cls) => { Mic = cls; } });
  const p = new Mic();
  const cmd = (data) => p.port.onmessage({ data });
  const feed = (n, v) => p.process([[new Float32Array(n).fill(v)]]);
  feed(128, 0.25);
  assert.equal(messages.length, 0);
  cmd('begin');
  for (let i = 0; i < 33; i++) feed(128, 0.5);
  cmd('mark');
  for (let i = 0; i < 2; i++) feed(128, 0.75);
  cmd('stop');
  feed(128, 0.25);
  assert.deepEqual(messages.map((m) => [m.type, m.samples?.length, m.samples?.[0]]), [
    ['pcm', 4096, 0.5], ['pcm', 128, 0.5], ['mark', undefined, undefined],
    ['pcm', 256, 0.75], ['stop', undefined, undefined],
  ]);
});

test('voice captions follow recording offset and duration without touching existing captions', () => {
  const old = { start: 7.75, end: 8, text: 'Elle yazıldı' };
  const r = mergeVoiceCues([old], [
    { start: 0.2, end: 0.5, text: 'çakışıyor' },
    { start: 0.6, end: 2, text: 'merhaba', words: [{ t: 'merhaba', s: 0.6, e: 2 }] },
  ], { start: 8, duration: 1, offset: 0.5 });
  assert.equal(r.added.length, 1);
  assert.equal(r.cues[0], old);
  assert.deepEqual(r.added[0], { start: 8.1, end: 8.5, text: 'merhaba', words: [{ t: 'merhaba', s: 8.1, e: 8.5 }] });
});
