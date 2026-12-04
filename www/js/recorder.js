// Alpicut — Kayıt stüdyosu: sıkıştırmasız (PCM/WAV) kayıt, giriş kazancı, canlı seviye + ortam gürültüsü ölçümü,
// geri sayımda gürültü profili öğrenme, kayıttan sonra ham/işlenmiş karşılaştırma ve stüdyo zinciri
import { app, h, toast, busy, uid, fmt } from './state.js';
import { I } from './icons.js';
import { openSheet, fields } from './sheets.js';
import * as WM from './wm.js';
import { processVoice, STUDIO_PRESETS, toWav } from './studio.js';
import { lsGet, lsSet } from './storage.js';

const MAX_SECONDS = 300;

export async function startRecorder({ mode = 'natural', gainDb = 0 } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Bu cihaz mikrofon kaydını desteklemiyor');
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) throw new Error('Bu cihaz WAV kaydını desteklemiyor');
  const natural = mode === 'natural';
  let ac, stream, node, sink, disposed = false;
  const release = () => {
    if (disposed) return;
    disposed = true;
    if (node?.port) { node.port.onmessage = null; node.port.close(); }
    try { node?.disconnect(); sink?.disconnect(); } catch (_) { /* kapanmış olabilir */ }
    stream?.getTracks().forEach((t) => t.stop());
    ac?.close().catch(() => {});
  };
  try {
    try { ac = new AC({ sampleRate: 48000, latencyHint: 'interactive' }); }
    catch (_) { ac = new AC(); }
    // Başlatma kullanıcı dokunuşundayken yapılır; izin beklerken bu söz boşta kalmaz.
    const resumed = ac.state === 'suspended' ? ac.resume().catch(() => {}) : Promise.resolve();
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: !natural, noiseSuppression: !natural, autoGainControl: !natural, channelCount: { ideal: 1 } },
    });
    let timer;
    try {
      await Promise.race([resumed, new Promise((r) => { timer = setTimeout(r, 1500); })]);
    } finally { clearTimeout(timer); }
    if (ac.state !== 'running') throw new Error('Mikrofon sesi başlatılamadı. Tekrar dokun.');
    const sr = ac.sampleRate;
    const src = ac.createMediaStreamSource(stream);
    const gain = ac.createGain();
    const setGain = (db) => { gain.gain.setTargetAtTime(Math.pow(10, db / 20), ac.currentTime, 0.015); };
    gain.gain.value = Math.pow(10, gainDb / 20);
    const an = ac.createAnalyser(); an.fftSize = 2048;
    src.connect(gain); gain.connect(an);
    const chunks = [];
    let recording = false, total = 0, markAt = 0, markAck, stopAck, stopResult, interrupted = false;
    const push = (samples) => {
      const n = Math.min(samples.length, sr * (MAX_SECONDS + 4) - total);
      if (n <= 0) return;
      chunks.push(n === samples.length ? samples : samples.slice(0, n));
      total += n;
    };
    try {
      await ac.audioWorklet.addModule(new URL('./mic-worklet.js', import.meta.url));
      node = new AudioWorkletNode(ac, 'alpicut-cap', { channelCount: 1, channelCountMode: 'explicit' });
      node.port.onmessage = ({ data }) => {
        if (data.type === 'pcm') push(data.samples);
        if (data.type === 'mark') { markAt = total; markAck?.(); markAck = null; }
        if (data.type === 'stop') { stopAck?.(); stopAck = null; }
      };
    } catch (_) {
      // Eski Android WebView: WAV kalır, yalnızca ana iş parçacığı yolu kullanılır.
      node = ac.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = (e) => { if (recording) push(new Float32Array(e.inputBuffer.getChannelData(0))); };
    }
    sink = ac.createGain(); sink.gain.value = 0;
    gain.connect(node); node.connect(sink); sink.connect(ac.destination);
    const command = (name, setAck) => new Promise((resolve) => {
      const timer = setTimeout(() => { setAck(null); resolve(false); }, 700);
      setAck(() => { clearTimeout(timer); resolve(true); });
      node.port.postMessage(name);
    });

    const buf = new Float32Array(2048);
    let peakHold = -90, peakT = 0, floor = -90;
    const level = () => {
      an.getFloatTimeDomainData(buf);
      let p = 0, q = 0;
      for (const v of buf) { const a = Math.abs(v); if (a > p) p = a; q += v * v; }
      const pk = 20 * Math.log10(p + 1e-9), rms = 10 * Math.log10(q / buf.length + 1e-12);
      const now = performance.now();
      if (pk > peakHold || now - peakT > 1200) { peakHold = pk; peakT = now; }
      floor = rms < floor ? rms : floor + 0.02;
      if (floor < -90) floor = rms;
      return { pk, rms, hold: peakHold, floor };
    };
    const trackEnded = () => { interrupted = true; };
    stream.getAudioTracks().forEach((t) => t.addEventListener('ended', trackEnded, { once: true }));
    let t0 = 0;
    return {
      level, setGain,
      get interrupted() { return interrupted || ac.state !== 'running'; },
      begin: () => { recording = true; node.port?.postMessage('begin'); },
      mark: async () => {
        if (node.port) {
          if (!await command('mark', (fn) => { markAck = fn; })) throw new Error('Mikrofon zamanlaması kurulamadı; tekrar dene.');
        } else markAt = total;
        t0 = performance.now();
      },
      elapsed: () => t0 ? Math.min(MAX_SECONDS, (performance.now() - t0) / 1000) : 0,
      stop: () => stopResult ||= (async () => {
        recording = false;
        try {
          const flushed = !node.port || await command('stop', (fn) => { stopAck = fn; });
          const n = Math.min(total, markAt + sr * MAX_SECONDS);
          const all = new Float32Array(n);
          let off = 0;
          for (const c of chunks) {
            if (off >= n) break;
            const part = c.subarray(0, n - off);
            all.set(part, off); off += part.length;
          }
          chunks.length = 0;
          return { noise: all.subarray(0, markAt), voice: all.subarray(markAt), sr, interrupted: interrupted || !flushed };
        } finally { release(); }
      })(),
      cancel: () => { recording = false; chunks.length = 0; release(); },
    };
  } catch (e) { release(); throw e; }
}

function meterEl() {
  const fill = h('i'), hold = h('b'), led = h('span', { class: 'clip-led' }, 'CLIP');
  const el = h('div', { class: 'meter-row' }, h('div', { class: 'meter vu' }, fill, hold), led);
  const set = (L) => {
    const pct = (d) => `${Math.max(0, Math.min(100, ((d + 60) / 60) * 100))}%`;
    fill.style.width = pct(L.pk);
    fill.style.background = L.pk > -3 ? 'var(--danger)' : L.pk > -12 ? '#FACC15' : 'var(--grad)';
    hold.style.left = pct(L.hold);
    led.classList.toggle('on', L.hold > -1);
  };
  return { el, set };
}

const floorLabel = (f) => (f < -62 ? ['çok sessiz ortam', 'ok'] : f < -52 ? ['iyi', 'ok'] : f < -44 ? ['biraz gürültülü', 'warn'] : ['gürültülü — temizleme önerilir', 'bad']);

export function openMic() {
  const st = {
    mode: lsGet('alpicut.micMode', 'natural'), gain: +lsGet('alpicut.micGain', '0'), playVideo: true,
    preset: lsGet('alpicut.micStudio', 'voiceover'), captions: lsGet('alpicut.micCaptions', '1') !== '0',
    phase: 'idle', take: null, processed: null, startT: 0, count: 0, status: '',
  };
  const project = app.P;
  const engine = app.engine;
  let panel, rec, opening, raf, audio, audioUrl, captionLabel, closed = false, previewing = false, previousGain, savedClip;
  const refresh = () => { if (!closed && panel) WM.refresh(panel); };
  const stopAudio = () => {
    if (audio) { audio.pause(); audio = null; }
    if (audioUrl) { URL.revokeObjectURL(audioUrl); audioUrl = null; }
  };
  const stopPreview = () => {
    if (!previewing) return;
    previewing = false;
    if (engine.out && previousGain != null) engine.out.gain.value = previousGain;
    if (app.P === project) app.pause();
  };
  const finish = () => {
    closed = true;
    document.removeEventListener('visibilitychange', onVisibility);
    cancelAnimationFrame(raf); stopAudio(); stopPreview(); rec?.cancel(); rec = null;
  };
  const onVisibility = () => { if (document.hidden && st.phase === 'rec') void endTake(true); };
  const monitor = async () => {
    if (rec?.interrupted) { rec.cancel(); rec = null; }
    if (rec) return rec;
    if (opening) return opening;
    const mode = st.mode;
    opening = startRecorder({ mode, gainDb: st.gain }).then((r) => {
      if (closed || st.mode !== mode) { r.cancel(); return; }
      r.setGain(st.gain);
      return (rec = r);
    });
    try { return await opening; }
    finally { opening = null; }
  };
  const micError = (e) => toast({
    NotAllowedError: 'Mikrofon izni verilmedi. AlpiCut’un uygulama izinlerini kontrol et.',
    NotFoundError: 'Mikrofon bulunamadı',
    NotReadableError: 'Mikrofon açılamadı. Başka bir uygulama kullanıyor olabilir.',
  }[e.name] || e.message || 'Mikrofon açılamadı', 5000);

  async function beginTake() {
    if (st.phase !== 'idle') return;
    st.phase = 'opening'; refresh();
    try {
      const r = await monitor();
      if (closed) return;
      if (!r) { st.phase = 'idle'; refresh(); return; }
      if (app.P !== project) { WM.close(panel); return; }
      app.pause();
      st.startT = engine.t;
      st.phase = 'count'; r.begin();
      for (let i = 3; i > 0; i--) {
        st.count = i; refresh();
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (closed || r !== rec) return;
        if (r.interrupted || document.hidden) throw new Error('Kayıt başlamadan mikrofon kesildi. Tekrar dene.');
      }
      await r.mark();
      if (closed || r !== rec) return;
      st.phase = 'rec';
      if (st.playVideo) {
        engine.ensureAudio();
        previousGain = engine.out?.gain.value;
        if (engine.out) engine.out.gain.value = 0;
        previewing = true; engine.seek(st.startT); app.play();
      }
      refresh();
    } catch (e) {
      rec?.cancel(); rec = null; stopPreview();
      if (!closed) { st.phase = 'idle'; micError(e); refresh(); }
    }
  }

  async function endTake(interrupted = false) {
    if (st.phase !== 'rec' || !rec) return;
    st.phase = 'stopping'; stopPreview(); refresh();
    const r = rec;
    try {
      const take = await r.stop();
      if (closed) return;
      if (take.voice.length < take.sr * 0.3) { toast('Kayıt çok kısa'); st.phase = 'idle'; }
      else {
        st.take = take; st.processed = null; st.phase = 'review';
        if (interrupted || take.interrupted) toast('Mikrofon kesildi. Alınabilen kayıt dinlemeye hazır.', 4500);
      }
    } catch (e) {
      if (!closed) { st.phase = 'idle'; micError(e); }
    } finally {
      if (r === rec) rec = null;
      refresh();
    }
  }

  document.addEventListener('visibilitychange', onVisibility);
  panel = openSheet({
    id: 'mic', title: 'Kayıt stüdyosu', onClose: finish,
    render: (body) => {
      cancelAnimationFrame(raf);
      if (st.phase === 'review') { review(body); return; }
      if (st.phase === 'saved' || st.phase === 'captioning') {
        captionLabel = h('p', { class: 'hint', 'aria-live': 'polite' }, st.status);
        body.append(captionLabel);
        if (st.phase === 'saved') body.append(
          h('button', { class: 'btn primary', onclick: captionSaved }, 'Altyazıyı tekrar dene'),
          h('button', { class: 'btn', onclick: () => WM.close(panel) }, 'Kapat'));
        return;
      }
      if (st.phase === 'saving') { body.append(h('p', { class: 'hint' }, 'Kayıt projeye ekleniyor…')); return; }
      if (st.phase === 'idle') {
        body.append(h('p', { class: 'hint' }, 'WAV kayıt. İlk üç saniye sessiz kal: ortam gürültüsü ölçülür. Konuşurken seviye sarıya ulaşmalı, kırmızıya değil.'));
        body.append(fields(st, [
          { label: 'Mikrofon modu', path: 'mode', type: 'chips', options: [['natural', 'Doğal stüdyo'], ['phone', 'Telefon işlemesi']], post: () => { lsSet('alpicut.micMode', st.mode); rec?.cancel(); rec = null; refresh(); } },
          { label: 'Giriş kazancı (dB)', path: 'gain', type: 'range', min: -12, max: 24, step: 1, def: 0, fmt: (x) => `${x > 0 ? '+' : ''}${x} dB`, post: () => { lsSet('alpicut.micGain', String(st.gain)); rec?.setGain(st.gain); } },
          { label: 'Kayıtta videoyu sessiz oynat', path: 'playVideo', type: 'toggle' },
        ]));
      }
      const m = meterEl(), info = h('div', { class: 'mic-info' }, rec ? 'Mikrofon açık' : 'Mikrofon kapalı');
      const time = h('div', { class: 'big-pct' }, st.phase === 'count' ? String(st.count) : fmt(rec?.elapsed() || 0));
      const active = st.phase === 'rec';
      const btn = h('button', { class: `rec-btn${active ? ' on' : ''}`, 'aria-label': active ? 'Kaydı bitir' : 'Kaydet',
        disabled: st.phase !== 'idle' && !active, onclick: () => active ? endTake() : beginTake() });
      body.append(h('div', { class: 'rec-wrap' }, m.el, info, time, btn));
      if (st.phase === 'count') body.append(h('p', { class: 'hint' }, 'Sessiz kal… ortam gürültüsü ölçülüyor'));
      if (st.phase === 'opening') body.append(h('p', { class: 'hint' }, 'Mikrofon açılıyor…'));
      if (st.phase === 'stopping') body.append(h('p', { class: 'hint' }, 'Kayıt tamamlanıyor…'));
      if (!rec && !opening && st.phase === 'idle') body.append(h('button', { class: 'btn block', onclick: async (e) => {
        const btn = e.currentTarget; btn.disabled = true;
        try { await monitor(); } catch (err) { if (!closed) micError(err); }
        finally { refresh(); }
      } }, 'Mikrofonu test et'));
      const tick = () => {
        if (closed || !body.isConnected) return;
        if (rec && (st.phase === 'idle' || st.phase === 'rec')) {
          const L = rec.level(); m.set(L);
          const [lbl, cls] = floorLabel(L.floor);
          info.className = `mic-info ${cls}`;
          info.textContent = `Ortam gürültüsü: ${Math.round(L.floor)} dB · ${lbl}`;
          if (st.phase === 'rec') {
            const elapsed = rec.elapsed(); time.textContent = fmt(elapsed);
            if (rec.interrupted || elapsed >= MAX_SECONDS) { void endTake(rec.interrupted); return; }
          }
        }
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    },
  });

  async function processTake(take, preset) {
    if (preset === 'none') return toWav(take.voice, take.sr);
    const b = busy('Stüdyo işleme…');
    try {
      return await processVoice(resample(take.voice, take.sr), STUDIO_PRESETS[preset] || STUDIO_PRESETS.voiceover,
        (p, t) => b.set(`${t} %${Math.round(p * 100)}`),
        { noise: take.noise.length > take.sr * 0.1 ? resample(take.noise, take.sr) : null });
    } finally { b.close(); }
  }

  function review(body) {
    const tk = st.take;
    const dur = tk.voice.length / tk.sr;
    body.append(h('p', { class: 'hint' }, `Kayıt hazır: ${dur.toFixed(1)} sn. Ham ve işlenmiş hâlini dinleyip karşılaştır.`));
    body.append(fields(st, [
      { label: 'Stüdyo işleme', path: 'preset', type: 'chips', options: [['none', 'Ham kayıt'], ...Object.entries(STUDIO_PRESETS).map(([k, v]) => [k, v.label])], post: () => { lsSet('alpicut.micStudio', st.preset); st.processed = null; } },
      { label: 'Kaydı ekleyince otomatik altyazı oluştur', path: 'captions', type: 'toggle', post: () => lsSet('alpicut.micCaptions', st.captions ? '1' : '0') },
    ]));
    if (st.captions) body.append(h('p', { class: 'hint' }, 'Yalnızca bu kayıt yazıya dökülür. İlk kullanımda Whisper modeli indirilir; sesin sunucuya gönderilmez.'));
    const play = (blob, btn) => {
      const same = audio?._b === btn;
      stopAudio();
      body.querySelectorAll('.mic-preview.primary').forEach((x) => x.classList.remove('primary'));
      if (same) return;
      audioUrl = URL.createObjectURL(blob);
      const a = new Audio(audioUrl); audio = a; a._b = btn; btn.classList.add('primary');
      const done = () => { if (a === audio) stopAudio(); btn.classList.remove('primary'); };
      a.onended = done;
      a.play().catch(() => { if (a === audio) { done(); toast('Çalınamadı'); } });
    };
    const rawB = h('button', { class: 'btn mic-preview', html: `${I.play} Ham`, onclick: () => play(toWav(tk.voice, tk.sr), rawB) });
    const proB = h('button', { class: 'btn mic-preview', html: `${I.play} İşlenmiş`, onclick: async () => {
      proB.disabled = true;
      const preset = st.preset;
      try {
        const blob = st.processed || await processTake(tk, preset);
        if (!closed && st.phase === 'review' && tk === st.take && preset === st.preset) { st.processed = blob; play(blob, proB); }
      } catch (_) { if (!closed) toast('Temizleme tamamlanamadı. Ham kayıt kullanılabilir.', 4500); }
      finally { proB.disabled = false; }
    } });
    body.append(h('div', { class: 'btn-row' }, rawB, proB));
    body.append(h('div', { class: 'btn-row' },
      h('button', { class: 'btn', html: `${I.trash} Tekrar kaydet`, onclick: () => { stopAudio(); st.take = null; st.processed = null; st.phase = 'idle'; refresh(); } }),
      h('button', { class: 'btn primary', html: `${I.check} Projeye ekle`, onclick: saveTake })));
  }

  async function saveTake() {
    if (closed || st.phase !== 'review' || app.P !== project) return;
    st.phase = 'saving'; stopAudio(); refresh();
    const tk = st.take;
    try {
      let blob;
      try { blob = st.processed || await processTake(tk, st.preset); }
      catch (_) { blob = toWav(tk.voice, tk.sr); if (!closed) toast('Temizleme tamamlanamadı; ham kayıt kullanıldı.', 4500); }
      if (closed || app.P !== project) return;
      const file = new File([blob], `Kayit_${Date.now()}.wav`, { type: 'audio/wav' });
      const [media] = await app.importFiles([file], true);
      if (closed || app.P !== project) return;
      if (!media) throw new Error('Kayıt eklenemedi. Tekrar dene.');
      savedClip = { id: uid(), mediaId: media.id, start: st.startT, in: 0, out: media.duration || tk.voice.length / tk.sr, volume: 1, fadeIn: 0.02, fadeOut: 0.05, role: 'voice', afx: { hp: false, low: 0, mid: 0, high: 0, comp: false } };
      project.audio.push(savedClip); app.commit();
      st.take = null; st.processed = null;
      if (st.captions) await captionSaved();
      else { toast('Kayıt eklendi'); WM.close(panel); }
    } catch (e) { if (!closed) { st.phase = 'review'; toast(e.message || 'Eklenemedi', 4000); refresh(); } }
  }

  async function captionSaved() {
    if (closed || !savedClip || st.phase === 'captioning') return;
    st.phase = 'captioning'; st.status = 'Kayıt eklendi. Altyazı hazırlanıyor…'; refresh();
    try {
      const { autoCaptions } = await import('./ai.js');
      if (closed || app.P !== project) return;
      const n = await autoCaptions({ provider: 'local', lang: lsGet('alpicut.asrLang', 'turkish'), audioClip: savedClip,
        onStatus: (status) => { st.status = status; if (captionLabel?.isConnected) captionLabel.textContent = status; } });
      toast(n ? `Kayıt ve ${n} altyazı satırı eklendi` : 'Kayıt eklendi. Çakışan eski altyazılar korundu.', 4500);
      if (!closed) WM.close(panel);
    } catch (e) {
      st.phase = 'saved';
      st.status = `Kayıt eklendi; altyazı oluşturulamadı: ${e.message || 'Bilinmeyen hata'}`;
      if (!closed) refresh(); else toast(st.status, 4500);
    }
  }
}

// 48 kHz'e (stüdyo zinciri) — kaynak zaten 48k ise aynen döner
function resample(x, sr) {
  if (sr === 48000) return x;
  const k = sr / 48000, n = Math.floor(x.length / k), out = new Float32Array(n);
  for (let i = 0; i < n; i++) { const p = i * k, j = Math.floor(p), f = p - j; out[i] = (x[j] || 0) * (1 - f) + (x[j + 1] || 0) * f; }
  return out;
}
