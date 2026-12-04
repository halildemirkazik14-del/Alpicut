import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Engine, projectDuration, projectMediaIds, exportRange } from '../www/js/engine.js';
import { parseSRT, toSRT, toVTT } from '../www/js/srt.js';
import { fmt } from '../www/js/state.js';

test('only current and nearby clips are opened, and removed clips release their decoder', () => {
  const P = { clips: Array.from({ length: 40 }, (_, i) => ({ id: String(i), type: 'video', in: 0, out: 3 })), layers: [], audio: [] };
  const makeEl = () => ({ pause() {}, removeAttribute() {}, load() { this.unloaded = true; }, remove() {} });
  const e = Object.assign(Object.create(Engine.prototype), {
    P, els: new Map(), nodes: new Map(), imgs: new Map(), media: new Map(),
    resize() {}, requestDraw() {}, _syncEl() {}, _prepare() {},
    elFor({ id }) { if (!this.els.has(id)) this.els.set(id, makeEl()); return this.els.get(id); },
  });
  e.sync(0);
  const first = e.els.get('0');
  assert.deepEqual([...e.els.keys()], ['0']);
  e.sync(2.5);
  assert.deepEqual([...e.els.keys()], ['0', '1']);
  const next = e.els.get('1');
  e.sync(9);
  assert.deepEqual([...e.els.keys()], ['3']);
  assert.equal(first.unloaded, true);
  assert.equal(next.unloaded, true);
  const current = e.els.get('3');
  P.clips.splice(3, 1);
  e.setProject(P);
  assert.equal(e.els.size, 0);
  assert.equal(current.unloaded, true);
});

test('preview quality decreases during sustained playback below 30 fps', () => {
  const e = { _pq: 1, _fq: { last: 0, sum: 0, n: 0, at: 0 }, resize() {} };
  for (let i = 1; i <= 80; i++) Engine.prototype._adaptQuality.call(e, i * 1000 / 28);
  assert.ok(e._pq < 1);
});

test('media references in nested layers survive reopening and backups', () => {
  const P = { clips: [{ mediaId: 'clip' }], audio: [{ mediaId: 'clip' }], layers: [{ kind: 'group', children: [{ kind: 'group', children: [{ kind: 'media', mediaId: 'nested' }] }] }] };
  assert.deepEqual([...projectMediaIds(P)], ['clip', 'nested']);
});

test('overlapping subtitle end times extend project to the latest ending cue', () => {
  const P = { clips: [], audio: [], layers: [], subs: { offset: 1, cues: [{ start: 1, end: 10 }, { start: 2, end: 3 }] } };
  assert.equal(projectDuration(P), 11);
});

test('subtitle import skips bad times; exports clamp timestamps to zero', () => {
  const lines = 'bozuk --> 00:00:04,000\nbad\n\n00:00:05,000 --> 00:00:04,000\nreversed\n\n00:00:01,000 --> 00:00:02,000\nok';
  assert.deepEqual(parseSRT(lines), [{ start: 1, end: 2, text: 'ok' }]);
  const cues = [{ start: -2, end: -0.5, text: 'skip' }, { start: -0.25, end: 1, text: 'keep' }];
  assert.equal(toSRT(cues), '1\n00:00:00,000 --> 00:00:01,000\nkeep\n');
  assert.equal(toVTT(cues), 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nkeep\n');
});

test('clamp the requested range and reject reversed or empty selections', () => {
  assert.deepEqual(exportRange(4, [1, 2]), [1, 2]);
  assert.deepEqual(exportRange(4, [-1, 9]), [0, 4]);
  assert.throws(() => exportRange(4, [1, 0]));
  assert.throws(() => exportRange(4, [4, 4]));
  assert.throws(() => exportRange(4, [NaN, 4]));
});

test('timeline time rolls over without displaying sixty seconds', () => {
  assert.equal(fmt(59.98), '01:00.0');
  assert.equal(fmt(59.98, false), '00:59');
});
