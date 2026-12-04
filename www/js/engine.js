// Alpicut — oynatma ve dışa aktarma motoru
import { RATIOS } from './presets.js';
import { drawClip, drawTransition, drawLayer, drawSubtitles, drawFx, clamp } from './render.js';
import { applyLayerFx } from './fxlib.js';
import { transGL } from './gltrans.js';
import { hasKeys, propAt } from './kf.js';
import { proxyMode } from './proxy.js';

// Hız eğrileri (CapCut tarzı): 0..1 arası 7 kontrol noktasında hız çarpanı
export const SPEED_CURVES = {
  montage: ['Montaj', [1.8, 1.8, 0.35, 0.35, 1.8, 1.8, 1.8]],
  hero: ['Kahraman anı', [1.6, 1.6, 0.25, 0.25, 0.25, 1.6, 1.6]],
  bullet: ['Mermi', [2.2, 0.3, 0.2, 0.2, 0.3, 2.2, 2.2]],
  jump: ['Zıplama', [0.6, 2.4, 0.6, 2.4, 0.6, 2.4, 0.6]],
  flashIn: ['Hızlı giriş', [3, 2.4, 1.6, 1, 1, 1, 1]],
  flashOut: ['Hızlı çıkış', [1, 1, 1, 1, 1.6, 2.4, 3]],
  slowEnd: ['Sonda yavaşla', [1.5, 1.5, 1.4, 1.2, 0.8, 0.4, 0.3]],
  ramp: ['Yavaştan hızlıya', [0.4, 0.6, 0.9, 1.2, 1.6, 2, 2.4]],
  // v1.9: reklam filmi tarzı speed ramp'ler
  carAd: ['Reklam: hızlı → ağır → hızlı', [2.6, 2.2, 0.22, 0.18, 0.22, 2.4, 2.8]],
  impact: ['Darbe anı', [1.4, 1.4, 1.4, 0.12, 0.6, 1.2, 1.4]],
  rise: ['Yükselme', [0.3, 0.45, 0.7, 1, 1.5, 2.2, 3]],
  fall: ['Alçalma', [3, 2.2, 1.5, 1, 0.7, 0.45, 0.3]],
  breathe: ['Nefes', [1.6, 0.5, 1.6, 0.5, 1.6, 0.5, 1.6]],
  reveal: ['Sinematik açılış', [0.25, 0.25, 0.3, 0.5, 1, 1.6, 2]],
  drift: ['Drift', [2.4, 2.4, 0.3, 0.3, 0.3, 0.3, 2.4]],
  dropBeat: ['Beat drop', [0.6, 0.6, 0.6, 3.2, 3.2, 1, 1]],
};
export function curvePts(c) { return Array.isArray(c.curve) ? c.curve : SPEED_CURVES[c.curve]?.[1]; }
export function curveSpeed(c, u) {
  const p = curvePts(c); if (!p) return c.speed || 1;
  const x = Math.max(0, Math.min(1, u)) * (p.length - 1), i = Math.min(p.length - 2, Math.floor(x)), f = x - i;
  return Math.max(0.1, p[i] + (p[i + 1] - p[i]) * f);
}
const curveCache = new Map();
function curveTable(c) {
  const p = curvePts(c); const key = p.join(',');
  if (curveCache.has(key)) return curveCache.get(key);
  const N = 200, cum = new Float32Array(N + 1);
  for (let i = 1; i <= N; i++) cum[i] = cum[i - 1] + (curveSpeed(c, (i - 0.5) / N)) / N;
  const tb = { cum, mean: cum[N] };
  curveCache.set(key, tb); return tb;
}
// klip içi zaman -> kaynak zamanı
export function curveSrc(c, local, len) {
  const tb = curveTable(c); const N = tb.cum.length - 1;
  const u = Math.max(0, Math.min(1, local / len)) * N, i = Math.min(N - 1, Math.floor(u)), f = u - i;
  const I = tb.cum[i] + (tb.cum[i + 1] - tb.cum[i]) * f;
  return c.in + (c.out - c.in) * (I / tb.mean);
}

export function clipLen(c) {
  if (c.type === 'image' || c.freeze) return Math.max(0.2, c.dur || 3);
  if (curvePts(c)) return Math.max(0.1, (c.out - c.in) / curveTable(c).mean);
  return Math.max(0.1, (c.out - c.in) / (c.speed || 1));
}

// Ana iz yerleşimi: geçişler üst üste biner
export function layoutClips(clips) {
  const out = [];
  let cursor = 0;
  clips.forEach((c, i) => {
    const len = clipLen(c);
    let td = 0;
    if (i > 0 && c.trans && c.trans.type !== 'none') {
      td = Math.min(c.trans.dur || 0.5, out[i - 1].len / 2, len / 2);
    }
    const start = Math.max(0, cursor - td);
    out.push({ clip: c, start, len, td, end: start + len });
    cursor = start + len;
  });
  return out;
}

// v1.6: yumuşak limiter — eski ayar (2 ms atak, sert diz, 20:1) yüksek seslerde bozulma/cızırtı üretiyordu
export function setLimiter(L, on) {
  if (on) { L.threshold.value = -2; L.knee.value = 2; L.ratio.value = 12; L.attack.value = 0.006; L.release.value = 0.25; }
  else { L.threshold.value = 0; L.knee.value = 0; L.ratio.value = 1; }
}

export function projectDuration(P) {
  const lay = layoutClips(P.clips);
  let d = lay.length ? lay[lay.length - 1].end : 0;
  P.layers.forEach((l) => { d = Math.max(d, l.end); });
  P.audio.forEach((a) => { d = Math.max(d, a.start + (a.out - a.in)); });
  const subOffset = Number(P.subs?.offset) || 0;
  for (const cue of P.subs?.cues || []) {
    if (Number.isFinite(cue.end)) d = Math.max(d, cue.end + subOffset);
  }
  return Math.max(d, 0.1);
}

// Her iki dışa aktarma motoru aynı sınırları kullanır.
export function exportRange(d, range) {
  const start = range ? clamp(Number(range[0]), 0, d) : 0;
  const end = range ? clamp(Number(range[1]), 0, d) : d;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error('Geçerli bir dışa aktarma aralığı seç.');
  return [start, end];
}

// grup katmanlarının çocuklarıyla birlikte düz liste
export function flatLayers(P) {
  const out = [];
  function visit(layers) {
    for (const l of layers || []) { out.push(l); if (l.kind === 'group') visit(l.children); }
  }
  visit(P.layers);
  return out;
}

export function projectMediaIds(P) {
  return new Set([...P.clips, ...flatLayers(P), ...P.audio].map((item) => item.mediaId).filter(Boolean));
}

export class Engine {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.P = null;
    this.media = new Map(); // mediaId -> {kind,url,...}
    this.els = new Map(); // itemId -> element
    this.imgs = new Map(); // mediaId -> Image
    this.nodes = new Map(); // element -> {gain}
    this.t = 0;
    this.playing = false;
    this.exporting = false;
    this.scale = 0.5;
    this.baseScale = 0.5; // durunca kullanılan keskin önizleme ölçeği
    this._pq = 0.75; // v1.8: oynatırken önizleme kalitesi (0.5..1, kare hızına göre kendini ayarlar)
    this.boxes = new Map();
    this.selectedId = null;
    this.guides = null;
    this.onTime = null;
    this.onEnd = null;
    this._raf = null;
    this._needDraw = true;
    // v1.6: önceden hazırlanan önizleme sesi (tek tampon, ses saatine bağlı oynatma)
    this._pmix = { sig: null, buf: null, busy: false, pend: null, at: 0, chk: 0 };
    this._bsrc = null;
    this.bufMode = false;
    this.hidden = document.createElement('div');
    this.hidden.style.cssText = 'position:fixed;left:-10px;top:-10px;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none';
    document.body.appendChild(this.hidden);
    this._loop = this._loop.bind(this);
    this._raf = requestAnimationFrame(this._loop);
  }

  setProject(P) {
    this.P = P;
    const ids = new Set([...P.clips.map((c) => c.id), ...flatLayers(P).map((l) => l.id), ...P.audio.map((a) => a.id)]);
    for (const [id, el] of this.els) {
      if (!ids.has(id)) this._releaseEl(id, el);
    }
    const mediaIds = projectMediaIds(P);
    for (const id of this.imgs.keys()) if (!mediaIds.has(id)) this.imgs.delete(id);
    this.resize();
    this.requestDraw();
  }

  get W() { return RATIOS[this.P?.ratio || '9:16'][0]; }
  get H() { return RATIOS[this.P?.ratio || '9:16'][1]; }

  resize(scale) {
    if (scale) this.baseScale = scale;
    // v1.8: oynatırken önizleme biraz düşük çözünürlükte çizilir (CapCut gibi), durunca keskinleşir
    this.scale = this.playing && !this.exporting ? Math.max(0.25, this.baseScale * this._pq) : this.baseScale;
    const w = Math.round(this.W * this.scale), h = Math.round(this.H * this.scale);
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    this.requestDraw();
  }

  requestDraw() { this._needDraw = true; }

  duration() { return this.P ? projectDuration(this.P) : 0; }

  // ---------- ses ----------
  // Grafik: öğe -> kazanç -> yüksek geçiren -> 3 bant EQ -> kompresör -> grup (konuşma/müzik/SFX) -> master -> limiter -> çıkış
  ensureAudio() {
    if (this.ac) { if (this.ac.state === 'suspended') this.ac.resume(); return; }
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      let ac;
      // v1.6: 'playback' gecikmesi — Android'de küçük tampon ses kesilmesi/cızırtı yapıyordu
      try { ac = new AC({ latencyHint: 'playback' }); } catch (_) { ac = new AC(); }
      this.ac = ac;
      this.master = ac.createGain();
      this.preMeter = ac.createAnalyser(); this.preMeter.fftSize = 1024;
      this.limiter = ac.createDynamicsCompressor();
      this.out = ac.createGain();
      this.postMeter = ac.createAnalyser(); this.postMeter.fftSize = 1024;
      this.master.connect(this.preMeter);
      this.master.connect(this.limiter);
      this.limiter.connect(this.out);
      this.out.connect(this.postMeter);
      this.out.connect(ac.destination);
      this.recDest = ac.createMediaStreamDestination();
      this.out.connect(this.recDest);
      this.buses = {};
      ['voice', 'music', 'sfx'].forEach((r) => { const g = ac.createGain(); this.buses[r] = g; });
      this.duck = ac.createGain();
      this.buses.voice.connect(this.master);
      this.buses.sfx.connect(this.master);
      this.buses.music.connect(this.duck); this.duck.connect(this.master);
      this.voiceMeter = ac.createAnalyser(); this.voiceMeter.fftSize = 1024;
      this.buses.voice.connect(this.voiceMeter);
      this.duckLevel = 1;
      this.meter = { peak: -90, clipUntil: 0, duckDb: 0 };
      this._buf = new Float32Array(1024);
      this.applyMix();
      for (const [el, id] of this._elIds()) this._connect(el, id);
    } catch (e) { console.warn('AudioContext yok', e); }
  }

  *_elIds() { for (const [id, el] of this.els) yield [el, id]; }

  mix() {
    const M = this.P?.mix || {};
    return {
      voice: M.voice ?? 1, music: M.music ?? 1, sfx: M.sfx ?? 1, master: M.master ?? 1, limiter: M.limiter !== false,
      duck: { on: !!M.duck?.on, amount: M.duck?.amount ?? 12, threshold: M.duck?.threshold ?? -38, attack: M.duck?.attack ?? 0.08, release: M.duck?.release ?? 0.45 },
    };
  }

  applyMix() {
    if (!this.ac) return;
    const m = this.mix();
    this.buses.voice.gain.value = m.voice; this.buses.music.gain.value = m.music; this.buses.sfx.gain.value = m.sfx;
    this.master.gain.value = m.master;
    setLimiter(this.limiter, m.limiter);
    if (!m.duck.on) { this.duckLevel = 1; this.duck.gain.value = 1; }
  }

  _rms(an) {
    an.getFloatTimeDomainData(this._buf);
    let s = 0, pk = 0;
    for (let i = 0; i < this._buf.length; i++) { const v = this._buf[i]; s += v * v; const a = Math.abs(v); if (a > pk) pk = a; }
    return { rms: 20 * Math.log10(Math.sqrt(s / this._buf.length) + 1e-9), peak: 20 * Math.log10(pk + 1e-9) };
  }

  // Her karede: ducking ve seviye ölçerleri
  _audioTick(dt) {
    if (!this.ac || !this.buses) return;
    const m = this.mix();
    if (m.duck.on) {
      const v = this._rms(this.voiceMeter).rms;
      const target = v > m.duck.threshold ? Math.pow(10, -m.duck.amount / 20) : 1;
      const tau = target < this.duckLevel ? m.duck.attack : m.duck.release;
      this.duckLevel += (target - this.duckLevel) * (1 - Math.exp(-dt / Math.max(0.01, tau)));
      this.duck.gain.setTargetAtTime(this.duckLevel, this.ac.currentTime, 0.02);
      this.meter.duckDb = 20 * Math.log10(this.duckLevel);
    }
    const pre = this._rms(this.preMeter), post = this._rms(this.postMeter);
    this.meter.peak = post.peak;
    if (pre.peak > -0.1) this.meter.clipUntil = performance.now() + 1200;
  }

  _connect(el, itemId) {
    if (!this.ac || this.nodes.has(el) || el.tagName === 'IMG') return;
    try {
      const ac = this.ac;
      const src = ac.createMediaElementSource(el);
      const gain = ac.createGain();
      const hp = ac.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 10;
      const lo = ac.createBiquadFilter(); lo.type = 'lowshelf'; lo.frequency.value = 160;
      const mid = ac.createBiquadFilter(); mid.type = 'peaking'; mid.frequency.value = 2500; mid.Q.value = 0.9;
      const hi = ac.createBiquadFilter(); hi.type = 'highshelf'; hi.frequency.value = 8000;
      const comp = ac.createDynamicsCompressor(); comp.ratio.value = 1; comp.threshold.value = 0;
      const post = ac.createGain();
      // v1.6: kompresör yalnızca açıkken zincirde (her klipte boşta çalışan kompresör işlemciyi yoruyordu)
      src.connect(gain); gain.connect(hp); hp.connect(lo); lo.connect(mid); mid.connect(hi); hi.connect(post);
      const dry = ac.createGain(), out = ac.createGain();
      post.connect(dry); dry.connect(out);
      const node = { src, gain, hp, lo, mid, hi, comp, post, dry, out, wet: [], role: null, sig: '', vfx: 'none', compOn: false, v: 1 };
      this.nodes.set(el, node);
      this._route(node, 'voice');
    } catch (e) { console.warn('ses bağlanamadı', e); }
    void itemId;
  }

  _route(node, role) {
    if (node.role === role) return;
    try { node.out.disconnect(); } catch (_) { /* yoksay */ }
    node.out.connect(this.buses[role] || this.buses.voice);
    node.role = role;
  }

  // ses öğesinin zincir ayarlarını uygula
  setChain(el, vol, o, defRole) {
    const n = this.nodes.get(el);
    vol = Math.max(0, vol);
    if (!n) { el.volume = clamp(vol); return; }
    el.volume = 1;
    // v1.6: seviye değişimi yumuşak (her karede ani atlama "fermuar" cızırtısı yapıyordu)
    if (Math.abs(n.v - vol) > 1e-4) { n.v = vol; n.gain.gain.setTargetAtTime(vol, this.ac.currentTime, 0.012); }
    this._route(n, o.role || defRole);
    const a = o.afx || {};
    if ((a.vfx || 'none') !== n.vfx) this._voiceFx(n, a.vfx || 'none');
    const sig = `${a.hp ? 1 : 0}|${a.low || 0}|${a.mid || 0}|${a.high || 0}|${a.comp ? 1 : 0}`;
    if (sig === n.sig) return;
    n.sig = sig;
    n.hp.frequency.value = a.hp ? 90 : 10;
    n.lo.gain.value = a.low || 0; n.mid.gain.value = a.mid || 0; n.hi.gain.value = a.high || 0;
    if (a.comp) { n.comp.threshold.value = -24; n.comp.ratio.value = 4; n.comp.knee.value = 6; n.comp.attack.value = 0.005; n.comp.release.value = 0.15; }
    if (!!a.comp !== n.compOn) {
      n.compOn = !!a.comp;
      try { n.hi.disconnect(); n.comp.disconnect(); } catch (_) { /* yoksay */ }
      if (n.compOn) { n.hi.connect(n.comp); n.comp.connect(n.post); } else n.hi.connect(n.post);
    }
  }

  setVol(el, v) { this.setChain(el, v, {}, 'voice'); }

  // Ses efektleri (gerçek zamanlı): eko, salon, telefon, megafon, robot, su altı, radyo
  _voiceFx(n, type) {
    const ac = this.ac;
    n.wet.forEach((x) => { try { x.disconnect(); } catch (_) { /* yoksay */ } if (x.stop) try { x.stop(); } catch (_) { /* yoksay */ } });
    n.wet = [];
    try { n.post.disconnect(); } catch (_) { /* yoksay */ }
    n.post.connect(n.dry);
    n.dry.gain.value = 1;
    n.vfx = type;
    if (type === 'none') return;
    const W = (x) => { n.wet.push(x); return x; };
    const wetOut = W(ac.createGain());
    wetOut.connect(n.out);
    const bp = (f, q) => { const b = W(ac.createBiquadFilter()); b.type = 'bandpass'; b.frequency.value = f; b.Q.value = q; return b; };
    const shaper = (k) => { const ws = W(ac.createWaveShaper()); const c = new Float32Array(1024); for (let i = 0; i < 1024; i++) { const x = (i / 512) - 1; c[i] = ((1 + k) * x) / (1 + k * Math.abs(x)); } ws.curve = c; return ws; };
    const impulse = (sec, decay) => { const len = Math.floor(ac.sampleRate * sec); const b = ac.createBuffer(2, len, ac.sampleRate); for (let ch = 0; ch < 2; ch++) { const d = b.getChannelData(ch); for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay); } return b; };
    switch (type) {
      case 'echo': {
        const d = W(ac.createDelay(1)); d.delayTime.value = 0.28;
        const fb = W(ac.createGain()); fb.gain.value = 0.42;
        n.post.connect(d); d.connect(fb); fb.connect(d); d.connect(wetOut); wetOut.gain.value = 0.6; break;
      }
      case 'hall': case 'room': {
        const cv = W(ac.createConvolver()); cv.buffer = impulse(type === 'hall' ? 2.8 : 0.9, type === 'hall' ? 2.2 : 3);
        n.post.connect(cv); cv.connect(wetOut); wetOut.gain.value = type === 'hall' ? 0.55 : 0.4; break;
      }
      case 'phone': { const f = bp(1700, 1.1); const s2 = shaper(6); n.post.connect(f); f.connect(s2); s2.connect(wetOut); n.dry.gain.value = 0; wetOut.gain.value = 1.6; break; }
      case 'megaphone': { const f = bp(1300, 0.8); const s2 = shaper(30); n.post.connect(f); f.connect(s2); s2.connect(wetOut); n.dry.gain.value = 0; wetOut.gain.value = 0.9; break; }
      case 'radio': { const f = bp(1500, 0.7); const s2 = shaper(12); n.post.connect(f); f.connect(s2); s2.connect(wetOut); n.dry.gain.value = 0.15; wetOut.gain.value = 1.2; break; }
      case 'robot': {
        const osc = W(ac.createOscillator()); osc.frequency.value = 55; osc.type = 'square';
        const ring = W(ac.createGain()); ring.gain.value = 0;
        osc.connect(ring.gain); osc.start();
        n.post.connect(ring); ring.connect(wetOut); n.dry.gain.value = 0.2; wetOut.gain.value = 1.4; break;
      }
      case 'underwater': { const lp = W(ac.createBiquadFilter()); lp.type = 'lowpass'; lp.frequency.value = 500; lp.Q.value = 6; n.post.connect(lp); lp.connect(wetOut); n.dry.gain.value = 0; wetOut.gain.value = 1.3; break; }
      case 'stadium': {
        const cv = W(ac.createConvolver()); cv.buffer = impulse(3.6, 1.6);
        const d = W(ac.createDelay(1)); d.delayTime.value = 0.12;
        n.post.connect(d); d.connect(cv); cv.connect(wetOut); wetOut.gain.value = 0.7; break;
      }
    }
  }

  // ---------- elemanlar ----------
  _releaseEl(id, el) {
    const n = this.nodes.get(el);
    if (n) {
      for (const node of [n.src, n.gain, n.hp, n.lo, n.mid, n.hi, n.comp, n.post, n.dry, n.out, ...n.wet]) {
        try { node.disconnect(); } catch (_) { /* yoksay */ }
        if (node.stop) { try { node.stop(); } catch (_) { /* yoksay */ } }
      }
      this.nodes.delete(el);
    }
    el.pause();
    el.removeAttribute('src');
    el.load();
    el.remove();
    this.els.delete(id);
  }

  elFor(item) {
    const m = this.media.get(item.mediaId);
    if (!m) return null;
    // kare kare dışa aktarmada: çözülmüş kaynak karesi
    if (this.frameFor && m.kind === 'video') { const c = this.frameFor(item); if (c) return c; }
    if (m.kind === 'image') {
      let img = this.imgs.get(m.id);
      if (!img) {
        img = new Image();
        img.onload = () => this.requestDraw();
        img.src = m.url;
        this.imgs.set(m.id, img);
      }
      return img;
    }
    if (this._share?.has(item.id)) { const he = this.els.get(this._share.get(item.id)); if (he) return he; }
    let el = this.els.get(item.id);
    // v1.6: proxy hazırsa önizlemede hafif kopya; dışa aktarmada her zaman orijinal
    const src = (m.purl && m.kind === 'video' && !this.exporting && proxyMode() !== 'off') ? m.purl : m.url;
    let carry = null;
    if (el && (el._mid !== m.id || (el._src !== src && !this.playing))) {
      if (el._mid === m.id) carry = el.currentTime;
      this._releaseEl(item.id, el);
      el = null;
    }
    if (!el) {
      el = document.createElement(m.kind === 'audio' ? 'audio' : 'video');
      el._mid = m.id;
      el._src = src;
      el.preload = 'auto';
      el.playsInline = true;
      el.setAttribute('playsinline', '');
      el.setAttribute('webkit-playsinline', '');
      el.src = src;
      if (carry != null) el.addEventListener('loadedmetadata', () => { try { if (!el.seeking && el._tgt == null) el.currentTime = carry; } catch (_) { /* yoksay */ } }, { once: true });
      el.addEventListener('seeked', () => {
        if (el._want != null && !this.playing && Math.abs(el.currentTime - el._want) > 0.04) { const w = el._want; el._want = null; try { el.currentTime = w; } catch (_) { /* yoksay */ } }
        this.requestDraw();
      });
      el.addEventListener('loadeddata', () => this.requestDraw());
      // Android WebView: duraklatılmış videoda ilk kare, bir arama yapılana kadar çözülmez (siyah önizleme)
      el.addEventListener('loadedmetadata', () => { if (el.paused && el.readyState < 2) { try { el.currentTime = Math.max(0.001, el.currentTime || 0); } catch (_) { /* yoksay */ } } this.requestDraw(); });
      this.hidden.appendChild(el);
      this.els.set(item.id, el);
      this._connect(el);
    }
    return el;
  }

  // Bir eleman için hedef zamanı uygula
  _syncEl(el, active, srcT, rate, vol, o = {}, defRole = 'voice') {
    if (!el || el.tagName === 'IMG') return;
    if (!active) {
      if (!el.paused) el.pause();
      return;
    }
    if (this.bufMode && this.playing) { if (!el.muted) el.muted = true; }
    else if (vol <= 0.001 && !hasKeys(o, 'vol')) { if (!el.muted) el.muted = true; } // v1.10: sessiz öğe (ör. bindirme kopyası) gerçekten sessiz — ses zinciri kurulamazsa çift ses olmasın
    else { if (el.muted) el.muted = false; this.setChain(el, vol, o, defRole); }
    if (!this.playing && Math.abs(el.playbackRate - rate) > 0.01) el.playbackRate = rate;
    el._tgt = this.playing ? null : srcT; // v1.7: kaydırma önizlemesi için hedef zaman
    if (this.playing) {
      // v1.10: kayma düzeltmesi. Eskiden 0,3 sn kayınca hemen arama yapılıyordu; yavaş çözülen (bindirme, ağır)
      // videoda arama onu daha da geride bırakıyor, sürekli arama → donma döngüsü oluşuyordu.
      // Şimdi: küçük kaymayı hızı hafifçe ayarlayarak kapat; büyük kaymada aramayı seyrek yap, arama sürerken bekle.
      const drift = el.currentTime - srcT; // + ileride, - geride
      const now = performance.now();
      if (el.seeking) { /* arama bitsin */ }
      else if (Math.abs(drift) > 0.75 && (!el._seekAt || now - el._seekAt > 1200)) {
        el._seekAt = now;
        el.currentTime = srcT + (drift < 0 ? Math.min(0.25, -drift * 0.15) : 0); // geride ise biraz ileri hedefle
      } else if (Math.abs(drift) > 0.08) {
        const adj = Math.max(-0.05, Math.min(0.05, -drift * 0.3)); // en fazla %5: sesde duyulur bozulma olmasın
        const want = rate * (1 + adj);
        if (Math.abs(el.playbackRate - want) > 0.01) el.playbackRate = want;
      } else if (Math.abs(el.playbackRate - rate) > 0.01) el.playbackRate = rate;
      if (el.paused) { const p = el.play(); if (p && p.catch) p.catch(() => {}); }
    } else {
      if (!el.paused) el.pause();
      // v1.5: arama sürerken yeni arama yığma (kaydırırken görüntü donmasın/kararmasın); bitince en son hedefe git
      if (el.seeking) { el._want = srcT; return; }
      el._want = null;
      if (Math.abs(el.currentTime - srcT) > 0.04) el.currentTime = srcT;
      else if (el.readyState < 2 && !el.seeking && el.readyState >= 1 && (!el._nudge || performance.now() - el._nudge > 600)) { el._nudge = performance.now(); try { el.currentTime = srcT + 0.001; } catch (_) { /* yoksay */ } }
    }
  }

  _prepare(el, srcT) {
    if (!el || el.tagName === 'IMG' || !el.paused) return;
    if (Math.abs(el.currentTime - srcT) > 0.05 && !el.seeking) el.currentTime = srcT;
  }

  sync(t) {
    const P = this.P;
    const lay = layoutClips(P.clips);
    const layers = flatLayers(P);
    const keep = new Set();
    let warmSlots = 3;
    const needed = (id, start, end) => {
      if (t >= start && t < end) { keep.add(id); return true; }
      if (t < start && start - t < 1.5 && warmSlots > 0) { warmSlots--; keep.add(id); return true; }
      return false;
    };
    // v1.11: bindirme kopyası (aynı medya, aynı başlangıç ve kaynak noktası) ana klibin video çözücüsünü paylaşır —
    // telefon aynı videoyu iki kez çözmez, iki eleman birbirini bekletip donmaz
    const share = new Map();
    if (!this.exporting) {
      for (const l of layers) {
        if (l.kind !== 'media' || l.loop || l.hidden || (l.volume ?? 0) > 0 || t >= l.end || l.start - t >= 1.5) continue;
        const host = lay.find((L) => L.clip.mediaId === l.mediaId && L.clip.type === 'video' && (L.clip.speed || 1) === 1 && !curvePts(L.clip) && !L.clip.freeze && Math.abs(L.start - l.start) < 1e-3 && Math.abs(L.start + L.len - l.end) < 0.05 && Math.abs((L.clip.in || 0) - (l.in || 0)) < 1e-3);
        if (host) share.set(l.id, host.clip.id);
      }
    }
    this._share = share;
    lay.forEach((L, i) => {
      const c = L.clip;
      if (c.type === 'image' || !needed(c.id, L.start, L.end)) return;
      const el = this.elFor(c);
      const active = t >= L.start && t < L.end;
      const local = t - L.start;
      let vol = c.volume ?? 1;
      // geçişte ses çapraz geçişi
      if (active && L.td > 0 && local < L.td) vol *= local / L.td;
      const next = lay[i + 1];
      if (active && next && next.td > 0 && t > next.start) vol *= 1 - (t - next.start) / next.td;
      if (hasKeys(c, 'vol')) vol *= propAt(c, 'vol', local);
      if (c.mute) vol = 0;
      if (c.freeze) {
        // donmuş kare: oynatma yok, ses yok
        if (el && !el.paused) el.pause();
        if (el && active && Math.abs(el.currentTime - c.freezeAt) > 0.03 && !el.seeking) el.currentTime = c.freezeAt;
        if (el && !active && t < L.start && L.start - t < 1.5) this._prepare(el, c.freezeAt);
        return;
      }
      if (curvePts(c)) {
        const sT = curveSrc(c, local, L.len);
        this._syncEl(el, active, sT, Math.max(0.0625, Math.min(16, curveSpeed(c, local / L.len))), vol, c, 'voice');
      } else this._syncEl(el, active, c.in + local * (c.speed || 1), c.speed || 1, vol, c, 'voice');
      if (!active && t < L.start && L.start - t < 1.5) this._prepare(el, c.in);
    });
    layers.forEach((l) => {
      if (l.kind !== 'media' || l.hidden || this.media.get(l.mediaId)?.kind === 'image' || !needed(l.id, l.start, l.end)) return;
      const el = this.elFor(l);
      if (!el || el.tagName === 'IMG') return;
      const active = t >= l.start && t < l.end;
      const local = t - l.start;
      const srcLen = Math.max(0.1, (l.out ?? el.duration ?? 1) - (l.in || 0));
      const srcT = (l.in || 0) + (l.loop ? local % srcLen : Math.min(local, srcLen - 0.05));
      if (this._share.has(l.id)) { const own = this.els.get(l.id); if (own && own !== el && !own.paused) own.pause(); return; } // ana klibin elemanı kullanılıyor; onu ana klip yönetir
      this._syncEl(el, active, srcT, 1, (l.mute || l.hidden) ? 0 : (l.volume ?? 0), l, 'voice');
      if (!active && t < l.start && l.start - t < 1.5) this._prepare(el, l.in || 0);
    });
    P.audio.forEach((a) => {
      const len = a.out - a.in;
      if (!needed(a.id, a.start, a.start + len)) return;
      const el = this.elFor(a);
      const active = t >= a.start && t < a.start + len;
      const local = t - a.start;
      let vol = a.volume ?? 1;
      if (a.fadeIn > 0) vol *= clamp(local / a.fadeIn);
      if (a.fadeOut > 0) vol *= clamp((len - local) / a.fadeOut);
      if (hasKeys(a, 'vol')) vol *= propAt(a, 'vol', local);
      if (a.mute) vol = 0;
      if (this.bufMode && this.playing) { if (el && !el.paused) el.pause(); return; }
      this._syncEl(el, active, a.in + local, 1, vol, a, a.sfx ? 'sfx' : 'music');
      if (!active && t < a.start && a.start - t < 1.5) this._prepare(el, a.in);
    });
    for (const [id, el] of this.els) if (!keep.has(id)) this._releaseEl(id, el);
  }

  // ---------- çizim ----------
  env() { return { W: this.W, H: this.H, S: this.scale, exporting: this.exporting, img: (id) => this.imgForMedia(id), seg: this.seg, elFor: (it) => this.elFor(it), analyser: this.offAnalyser || this.preMeter, playing: this.playing, maskFor: this.maskFor || null }; }

  imgForMedia(id) {
    const m = this.media.get(id);
    if (!m || m.kind !== 'image') return null;
    let img = this.imgs.get(id);
    if (!img) { img = new Image(); img.onload = () => this.requestDraw(); img.src = m.url; this.imgs.set(id, img); }
    return img;
  }

  draw(t = this.t, duration = this.duration()) {
    const P = this.P;
    if (!P) return;
    const ctx = this.ctx;
    const env = this.env();
    const { W, H } = env;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.filter = 'none';
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = P.fx?.bg || '#000';
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.setTransform(this.scale, 0, 0, this.scale, 0, 0);

    const lay = layoutClips(P.clips);
    const act = lay.filter((L) => t >= L.start && t < L.end);
    const dc = (L) => () => drawClip(ctx, L.clip, this.elFor(L.clip), t - L.start, L.len, env);
    if (act.length >= 2) {
      const a = act[act.length - 2], b = act[act.length - 1];
      const p = clamp((t - b.start) / Math.max(0.01, b.td));
      const type = b.clip.trans.type;
      let done = false;
      if (type.startsWith('gl:')) done = this._glTransition(type.slice(3), a, b, p, t, env);
      if (!done) drawTransition(ctx, type.startsWith('gl:') ? 'fade' : type, p, dc(a), dc(b), env);
    } else if (act.length === 1) dc(act[0])();

    this.boxes.clear();
    P.layers.forEach((l) => {
      if (t < l.start || t >= l.end || l.hidden) return;
      if (l.kind === 'adjust' || l.kind === 'fx') { applyLayerFx(ctx, l, t, env, P.markers); return; }
      const still = !this.playing && !this.exporting && l.id === this.selectedId;
      const box = drawLayer(ctx, l, t, env, l.kind === 'media' ? this.elFor(l) : null, still);
      if (box) this.boxes.set(l.id, box);
    });
    if (!this.exporting || P.subs?.burn !== false) drawSubtitles(ctx, P.subs, t, env);
    drawFx(ctx, P.fx, t, duration, env);

    if (!this.exporting && !this._noSel) this._drawSelection(ctx, t);
  }

  // v1.7: proje kapağı için yüksek kaliteli anlık görüntü (seçim çerçevesi olmadan, katmanlarla birlikte)
  snapshot(maxW = 540) {
    if (!this.P || !this.canvas.width) return null;
    try {
      this._noSel = true; this.draw(this.t);
      const k = Math.min(1, maxW / this.canvas.width);
      const c = document.createElement('canvas');
      c.width = Math.round(this.canvas.width * k); c.height = Math.round(this.canvas.height * k);
      const x = c.getContext('2d'); x.imageSmoothingQuality = 'high';
      x.drawImage(this.canvas, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.86);
    } catch (_) { return null; } finally { this._noSel = false; this.requestDraw(); }
  }

  // v1.6: stop-motion — kağıt efektleri aktifken kareler tutulur (varsayılan 8 kare/sn)
  _stopFps(t) {
    for (const l of this.P?.layers || []) if (l.kind === 'fx' && !l.hidden && (l.effect === 'paper' || l.effect === 'cutout') && t >= l.start && t < l.end) return l.fps || 8;
    return 0;
  }
  holdSkip(t) {
    const f = this._stopFps(t);
    if (!f) { this._smK = null; return false; }
    const k = Math.floor(t * f);
    if (k === this._smK) return true;
    this._smK = k; return false;
  }

  // gl-transitions: iki klibi ayrı tuvallere çiz, shader ile birleştir
  _glTransition(raw, a, b, p, t, env) {
    const T = transGL();
    if (!T) return false;
    const cw = this.canvas.width, ch = this.canvas.height;
    const off = (i) => {
      this._offs = this._offs || [];
      let c = this._offs[i];
      if (!c) { c = document.createElement('canvas'); this._offs[i] = c; }
      if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
      const x = c.getContext('2d');
      x.setTransform(1, 0, 0, 1, 0, 0); x.globalAlpha = 1; x.filter = 'none'; x.globalCompositeOperation = 'source-over';
      x.fillStyle = this.P.fx?.bg || '#000'; x.fillRect(0, 0, cw, ch);
      x.setTransform(this.scale, 0, 0, this.scale, 0, 0);
      return x;
    };
    const A = off(0), B = off(1);
    drawClip(A, a.clip, this.elFor(a.clip), t - a.start, a.len, env);
    drawClip(B, b.clip, this.elFor(b.clip), t - b.start, b.len, env);
    const e = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
    const out = T.render(raw, A.canvas, B.canvas, e, cw, ch);
    if (!out) return false;
    const ctx = this.ctx;
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(out, 0, 0); ctx.restore();
    return true;
  }

  _drawSelection(ctx, t) {
    const S = this.scale;
    const l = this.P.layers.find((x) => x.id === this.selectedId);
    if (this.guides && this.P.ratio === '9:16') {
      // kısa video güvenli alanı (platform arayüzünün kapattığı bölgeler dışı)
      ctx.save();
      ctx.strokeStyle = 'rgba(250,204,21,.7)'; ctx.lineWidth = 2 / S; ctx.setLineDash([8 / S, 8 / S]);
      ctx.strokeRect(this.W * 0.06, this.H * 0.1, this.W * 0.78, this.H * 0.68);
      ctx.restore();
    }
    if (this.guides) {
      ctx.save();
      ctx.strokeStyle = '#E879F9'; ctx.lineWidth = 2 / S; ctx.setLineDash([12 / S, 10 / S]);
      if (this.guides.x) { ctx.beginPath(); ctx.moveTo(this.W / 2, 0); ctx.lineTo(this.W / 2, this.H); ctx.stroke(); }
      if (this.guides.y) { ctx.beginPath(); ctx.moveTo(0, this.H / 2); ctx.lineTo(this.W, this.H / 2); ctx.stroke(); }
      ctx.restore();
    }
    if (!l || t < l.start || t >= l.end) return;
    const b = this.boxes.get(l.id);
    if (!b) return;
    ctx.save();
    ctx.translate(b.x, b.y);
    ctx.rotate(((b.rot || 0) * Math.PI) / 180);
    ctx.strokeStyle = (window.__themeColor || '#A855F7');
    ctx.lineWidth = 4 / S;
    ctx.setLineDash([16 / S, 10 / S]);
    ctx.strokeRect(-b.w / 2 - 10, -b.h / 2 - 10, b.w + 20, b.h + 20);
    ctx.restore();
  }

  // Ön izlemede dokunma ile katman bul
  hitTest(nx, ny) {
    const x = nx * this.W, y = ny * this.H;
    const list = this.P.layers.filter((l) => this.t >= l.start && this.t < l.end && !l.hidden && l.kind !== 'adjust' && l.kind !== 'fx').reverse();
    for (const l of list) {
      const b = this.boxes.get(l.id);
      if (!b) continue;
      const a = -((b.rot || 0) * Math.PI) / 180;
      const dx = x - b.x, dy = y - b.y;
      const rx = dx * Math.cos(a) - dy * Math.sin(a), ry = dx * Math.sin(a) + dy * Math.cos(a);
      if (Math.abs(rx) <= b.w / 2 + 30 && Math.abs(ry) <= b.h / 2 + 30) return l;
    }
    return null;
  }

  // ---------- oynatma ----------
  play({ restartAtEnd = true } = {}) {
    if (!this.P) return;
    this.ensureAudio();
    const d = this.duration();
    if (restartAtEnd && this.t >= d - 0.05) this.t = 0;
    this.playing = true;
    this._t0 = this.t;
    this._n0 = performance.now();
    this._fq = { last: 0, sum: 0, n: 0, at: performance.now() };
    this.resize();
    this._startBuf();
  }

  // v1.8: oynatma kare hızını izle; telefon yetişemiyorsa önizleme çözünürlüğünü düşür, rahatsa yükselt
  _adaptQuality(now) {
    const q = this._fq; if (!q) return;
    if (q.last) { q.sum += now - q.last; q.n++; }
    q.last = now;
    if (now - q.at < 1000 || q.n < 10) return;
    const avg = q.sum / q.n; q.sum = 0; q.n = 0; q.at = now;
    let pq = this._pq;
    if (avg > 34 && pq > 0.5) pq = Math.max(0.5, pq * 0.8);
    else if (avg < 20 && pq < 1) pq = Math.min(1, pq * 1.12);
    if (pq !== this._pq) { this._pq = pq; this.resize(); }
  }

  pause() {
    this.playing = false;
    this._fq = null;
    this.resize();
    this._stopBuf();
    this.sync(this.t);
    this.requestDraw();
  }

  seek(t) {
    this.t = clamp(t, 0, this.duration());
    if (this.playing) { this._t0 = this.t; this._n0 = performance.now(); this._startBuf(); }
    this.sync(this.t);
    this.requestDraw();
  }

  // ---------- v1.6: önceden karışmış önizleme sesi ----------
  // Tüm ses (klipler, müzik, SFX, efektler, ducking, limiter) arka planda tek tampona karılır.
  // Oynatırken yalnızca bu tampon çalar; videolar sessiz kalıp ses saatini izler.
  // Böylece video takılsa ya da konum düzeltilse bile ses kesilmez, tıklamaz, cızırdamaz.
  _audioSig() {
    const P = this.P; if (!P) return '';
    const pick = (o) => [o.id, o.mediaId, o.type, o.in, o.out, o.speed, o.curve, o.volume, o.mute, o.freeze, o.dur,
      o.trans && o.trans.type !== 'none' ? [o.trans.type, o.trans.dur] : 0, o.role, o.afx, o.kf?.vol, o.start, o.end, o.loop, o.hidden, o.fadeIn, o.fadeOut, o.sfx];
    return JSON.stringify([P.clips.map(pick), flatLayers(P).filter((l) => l.kind === 'media').map(pick), P.audio.map(pick), P.mix || null]);
  }

  _preMixTick(now) {
    const pm = this._pmix;
    if (pm.busy || now - pm.chk < 400) return;
    pm.chk = now;
    const d = this.duration();
    if (d > 300) return; // çok uzun projede bellek için canlı yol
    const sig = this._audioSig();
    if (sig === pm.sig) { pm.pend = null; return; }
    if (pm.pend !== sig) { pm.pend = sig; pm.at = now; return; }
    if (now - pm.at < 700) return; // düzenleme bitsin
    this._renderPreMix(sig, d);
  }

  async _renderPreMix(sig, d) {
    const pm = this._pmix;
    pm.busy = true;
    try {
      if (!this.ac) this.ensureAudio();
      const sr = this.ac?.sampleRate || 48000;
      const { mixdown } = await import('./mixdown.js');
      const buf = await mixdown(this, this.P, d, { sampleRate: sr, shouldCancel: () => this.exporting });
      if (buf && this._audioSig() === sig) { pm.buf = buf; pm.sig = sig; }
    } catch (e) { console.warn('önizleme sesi hazırlanamadı', e); pm.sig = sig; pm.buf = null; }
    pm.busy = false; pm.pend = null;
  }

  _acNow() {
    const ac = this.ac;
    try {
      const o = ac.getOutputTimestamp && ac.getOutputTimestamp();
      if (o && o.contextTime > 0 && o.performanceTime > 0) return o.contextTime + (performance.now() - o.performanceTime) / 1000;
    } catch (_) { /* yoksay */ }
    return ac.currentTime;
  }

  _startBuf() {
    this._stopBuf();
    const pm = this._pmix, ac = this.ac;
    this.bufMode = false;
    if (!ac || !pm.buf || pm.sig !== this._audioSig() || this.exporting || this.offline) return;
    try {
      const s = ac.createBufferSource(); s.buffer = pm.buf;
      const g = ac.createGain(); g.gain.value = 0;
      s.connect(g); g.connect(this.out); g.connect(this.preMeter);
      const when = ac.currentTime + 0.04;
      s.start(when, Math.min(this.t, pm.buf.duration));
      g.gain.setTargetAtTime(1, when, 0.004);
      this._bsrc = { s, g }; this._acT0 = when; this._bt0 = this.t;
      this.bufMode = true;
      // canlı yoldaki elemanları sustur
      for (const n of this.nodes.values()) n.out.gain.setTargetAtTime(0, ac.currentTime, 0.005);
    } catch (e) { console.warn(e); this.bufMode = false; }
  }

  _stopBuf() {
    const b = this._bsrc; this._bsrc = null;
    const ac = this.ac;
    if (b && ac) {
      try { const n = ac.currentTime; b.g.gain.setTargetAtTime(0, n, 0.006); b.s.stop(n + 0.05); } catch (_) { /* yoksay */ }
      setTimeout(() => { try { b.g.disconnect(); } catch (_) { /* yoksay */ } }, 200);
    }
    if (this.bufMode && ac) for (const n of this.nodes.values()) n.out.gain.setTargetAtTime(1, ac.currentTime + 0.06, 0.005);
    this.bufMode = false;
  }

  _loop() {
    this._raf = requestAnimationFrame(this._loop);
    if (!this.P || this.offline) return;
    try { this._tick(); } catch (e) {
      // çizim hatası her karede tekrarlanmasın: bildir ve oynatmayı durdur
      const now = performance.now();
      if (!this._errAt || now - this._errAt > 4000) { this._errAt = now; import('./guard.js').then((g) => { g.logError('draw', e); g.showCrash(e.message || String(e)); }); }
      this.playing = false;
    }
  }

  _tick() {
    if (this.playing) {
      const d = this.duration();
      if (this.bufMode && this.ac) this.t = this._bt0 + Math.max(0, this._acNow() - this._acT0); // ses saati
      else this.t = this._t0 + (performance.now() - this._n0) / 1000;
      const end = this._recordEnd ?? d;
      if (this.t >= end) {
        this.t = end;
        this.playing = false;
        this._fq = null;
        this.resize();
        this._stopBuf();
        const last = Math.max(0, end - 0.001);
        this.sync(last);
        this.draw(last, d); // son kare siyah kalmasın
        if (this.onTime) this.onTime(this.t);
        if (this.onEnd) this.onEnd();
        return;
      }
      this.sync(this.t);
      if (!this.exporting) this._adaptQuality(performance.now());
      if (!this.holdSkip(this.t)) this.draw(this.t, d);
      this._audioTick(1 / 60);
      if (this.onTime) this.onTime(this.t);
    } else {
      if (!this.exporting) this._preMixTick(performance.now());
      if (!this._needDraw) return;
      this._needDraw = false;
      const d = this.duration();
      this.draw(this.t >= d ? Math.max(0, d - 0.001) : this.t, d);
    }
  }

  // ---------- dışa aktarma ----------
  static pickMime() {
    const list = [
      'video/mp4;codecs=avc1.640028,mp4a.40.2',
      'video/mp4;codecs=avc1,mp4a',
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ];
    if (!window.MediaRecorder) return null;
    return list.find((m) => { try { return MediaRecorder.isTypeSupported(m); } catch (_) { return false; } }) || '';
  }

  // v1.5: önce kare kare (çevrimdışı) dışa aktarma; desteklenmezse eski gerçek zamanlı kayıt
  async export(opts = {}) {
    const { offlineSupported, exportOffline } = await import('./exporter.js');
    if (offlineSupported() && !opts.legacy) {
      try {
        const r = await exportOffline(this, opts);
        return r;
      } catch (e) {
        console.warn('Kare kare dışa aktarma olmadı, eski yönteme geçiliyor', e);
        try { (await import('./guard.js')).logError('export-offline', e); } catch (_) { /* yoksay */ }
        if (opts.shouldCancel?.()) return null;
        opts.onStage?.('Uyumluluk modu: gerçek zamanlı kayıt…');
      }
    }
    return this.exportRealtime(opts);
  }

  async exportRealtime({ res = 1, fps = 30, bitrate = 10e6, abr = 192000, range = null, onProgress, shouldCancel } = {}) {
    if (!window.MediaRecorder || !this.canvas.captureStream) throw new Error('Bu cihaz video kaydını desteklemiyor.');
    const d = this.duration();
    const [start, end] = exportRange(d, range);
    this.pause();
    this.ensureAudio();
    const oldScale = this.baseScale, oldTime = this.t;
    this.exporting = true;
    let stream, rec;
    try {
      this.resize(res);
      const mime = Engine.pickMime();
      stream = this.canvas.captureStream(fps);
      if (this.recDest) this.recDest.stream.getAudioTracks().forEach((tr) => stream.addTrack(tr));
      rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: bitrate, audioBitsPerSecond: abr } : undefined);
      const chunks = [];
      let recError = null;
      rec.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
      const done = new Promise((resolve) => { rec.onstop = resolve; rec.onerror = (e) => { recError = e.error || new Error('Video kaydı kesildi.'); resolve(); }; });

      this.seek(start);
      await new Promise((r) => setTimeout(r, 600));
      if (shouldCancel?.()) return null;
      this.draw(start, d);
      this._recordEnd = end;
      rec.start(250);
      this.play({ restartAtEnd: false });
      let cancelled = false;
      await new Promise((resolve) => {
        const check = () => {
          if (shouldCancel?.()) { cancelled = true; resolve(); return; }
          onProgress?.(clamp((this.t - start) / (end - start)));
          if (!this.playing || recError) { resolve(); return; }
          requestAnimationFrame(check);
        };
        check();
      });
      if (rec.state !== 'inactive') rec.stop();
      await done;
      if (recError) throw recError;
      if (cancelled) return null;
      if (this.t < end - 0.05) throw new Error('Video tamamlanmadan kayıt durdu.');
      const type = (rec.mimeType || mime || 'video/webm').split(';')[0];
      let blob = new Blob(chunks, { type });
      if (!blob.size) throw new Error('Video kaydı oluşturulamadı.');
      if (type.includes('webm')) { try { const { fixWebmDuration } = await import('./webmfix.js'); blob = await fixWebmDuration(blob, (end - start) * 1000); } catch (_) { /* yoksay */ } }
      return { blob, ext: type.includes('mp4') ? 'mp4' : 'webm' };
    } finally {
      this._recordEnd = null;
      if (rec && rec.state !== 'inactive') { try { rec.stop(); } catch (_) { /* yoksay */ } }
      stream?.getVideoTracks().forEach((tr) => tr.stop());
      this.exporting = false;
      this.pause();
      this.resize(oldScale);
      this.seek(oldTime);
    }
  }
}
