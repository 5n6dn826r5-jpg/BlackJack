/* Soundeffekte für Blackjack
   Alle Klänge liegen in einer Datei (sfx.mp3, 185 kB) und werden mit Web Audio gespielt: ohne Verzögerung,
   auch offline (der Service Worker speichert die Datei), auf iPhone erst nach der ersten Berührung.
   Gemacht mit earshot: neue Takes von gemeinfreien Aufnahmen (Karte, Chips, Mischen, Gläser, Maustaste).
   Einstellungen: localStorage 'bj-sfx' = {on, vol}. Ohne Web Audio bleibt alles still, das Spiel läuft weiter. */
(function (root) {
  'use strict';
  const SRC = 'sfx.mp3';
  // Name: [Start ms, Länge ms, Treffer ms] je Variante. Treffer = Moment, der auf die Animation fällt.
  const MAP = {"deal":[[0,424,150],[544,404,138],[1069,406,146],[1594,401,162],[2115,400,134],[2635,407,148],[3162,389,130],[3671,410,142]],"flip":[[4200,365,110],[4685,359,110]],"chip":[[5164,157,64],[5441,210,4],[5771,135,60],[6026,86,4],[6232,86,2],[6438,98,4],[6656,104,2],[6881,95,2]],"chipoff":[[7096,97,4],[7313,166,2],[7599,177,4]],"shuffle":[[7896,1238,0],[9253,1316,0]],"win":[[10689,678,0],[11487,626,0],[12234,628,0]],"blackjack":[[12981,1081,0]],"lose":[[14182,319,0],[14621,318,0]],"click":[[15060,129,0],[15309,130,0],[15559,131,0]]};
  const MIX = { deal: -4, flip: -4, chip: -6, chipoff: -11, shuffle: -8, win: -3, blackjack: -1, lose: -10, click: -18 }; // dB
  const VOICES = { deal: 3, flip: 1, chip: 4, chipoff: 2, shuffle: 1, win: 1, blackjack: 1, lose: 1, click: 2 };
  const GAP = { deal: 45, flip: 120, chip: 28, chipoff: 60, shuffle: 900, win: 300, blackjack: 400, lose: 300, click: 70 }; // ms
  const VARY = { deal: 0.03, chip: 0.04, chipoff: 0.04, click: 0.03 };   // kleine Tonhöhen-Streuung, wie echte Handgriffe
  const KEY = 'bj-sfx';
  const AC = root.AudioContext || root.webkitAudioContext;
  const doc = root.document;

  const st = read();
  let ctx = null, out = null, buf = null, raw = null, loading = null, starts = null, primed = false, asked = 0;
  const voices = {}, lastAt = {}, lastVar = {};

  function read() {
    try { const s = JSON.parse(localStorage.getItem(KEY) || 'null'); if (s && typeof s === 'object') return { on: s.on !== false, vol: clamp(+s.vol, 0.8) }; } catch (e) { /* privat */ }
    return { on: true, vol: 0.8 };
  }
  function clamp(v, d) { return isFinite(v) ? Math.min(1, Math.max(0, v)) : d; }
  function write() { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch (e) { /* privat */ } }
  const level = () => st.on ? st.vol * st.vol : 0;

  /* Datei holen (darf vor der ersten Berührung passieren), dekodieren erst mit Audio-Kontext */
  function fetchRaw() {
    if (!raw) raw = fetch(SRC).then(r => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); }).catch(() => { raw = null; return null; });
    return raw;
  }
  function ensure() {
    if (ctx || !AC) return ctx;
    try { ctx = new AC({ latencyHint: 'interactive' }); } catch (e) { try { ctx = new AC(); } catch (e2) { return null; } }
    const lim = ctx.createDynamicsCompressor();          // Überlagerungen dürfen nie übersteuern
    lim.threshold.value = -8; lim.knee.value = 6; lim.ratio.value = 8; lim.attack.value = 0.003; lim.release.value = 0.15;
    out = ctx.createGain(); out.gain.value = level();
    out.connect(lim); lim.connect(ctx.destination);
    return ctx;
  }
  function decode(ab) {
    return new Promise((res, rej) => {
      try { const p = ctx.decodeAudioData(ab, res, rej); if (p && p.then) p.then(res, rej); } catch (e) { rej(e); }
    });
  }
  function load() {
    if (buf || loading || !st.on || !ensure()) return loading;
    loading = fetchRaw().then(ab => ab ? decode(ab.slice(0)) : null).then(b => {
      if (!b) { loading = null; return null; }
      buf = b; align(); return b;
    }).catch(() => { loading = null; });
    return loading;
  }
  /* Jeder Dekoder verschiebt mp3 ein wenig: den echten Anfang jedes Klangs in der Datei suchen */
  function align() {
    const x = buf.getChannelData(0), sr = buf.sampleRate;
    starts = {};
    for (const k in MAP) starts[k] = MAP[k].map(([off]) => {
      const a = Math.max(0, Math.floor((off / 1000 - 0.06) * sr)), b = Math.min(x.length, Math.floor((off / 1000 + 0.06) * sr));
      for (let i = a; i < b; i++) if (Math.abs(x[i]) > 0.002) return Math.max(0, i / sr - 0.001);
      return off / 1000;
    });
  }

  /* iPhone und Android geben Ton erst nach einer Berührung frei */
  function unlock() {
    if (!st.on) return;
    const c = ensure(); if (!c) return;
    if (c.state !== 'running') { try { const p = c.resume(); if (p && p.catch) p.catch(() => {}); } catch (e) { /* nächste Berührung */ } }
    if (!primed) {
      try { const s = c.createBufferSource(); s.buffer = c.createBuffer(1, 1, 22050); s.connect(c.destination); s.start(0); primed = true; } catch (e) { /* egal */ }
    }
    load();
  }
  ['pointerdown', 'touchend', 'mousedown', 'keydown', 'click'].forEach(t => root.addEventListener(t, unlock, { capture: true, passive: true }));
  try { if (root.navigator && navigator.audioSession) navigator.audioSession.type = 'ambient'; } catch (e) { /* ältere Browser */ } // Stummschalter gilt, Musik läuft weiter

  function stopAll(fade) {
    if (!ctx) return;
    const t = ctx.currentTime;
    for (const k in voices) for (const v of voices[k].splice(0)) { try { v.g.gain.setTargetAtTime(0, t, fade || 0.02); v.s.stop(t + 0.1); } catch (e) { /* schon zu Ende */ } }
  }
  if (doc) doc.addEventListener('visibilitychange', () => { if (doc.hidden) stopAll(0.01); });

  /* kind: Name aus MAP. o.at: in wie vielen ms der Treffer hörbar sein soll (passend zur Animation). o.db: lauter/leiser */
  function play(kind, o) {
    o = o || {};
    asked = (root.performance || Date).now();
    if (!st.on || !MAP[kind] || (doc && doc.hidden)) return false;
    const c = ctx;
    if (!c || !buf || c.state !== 'running') { load(); return false; }
    const now = c.currentTime, at = Math.max(0, +o.at || 0), list = MAP[kind];
    const hitTime = now + at / 1000;
    if (lastAt[kind] != null && Math.abs(hitTime - lastAt[kind]) * 1000 < GAP[kind]) return false;   // kein Doppelschlag
    lastAt[kind] = hitTime;
    let i = Math.floor(Math.random() * list.length);
    if (list.length > 1 && i === lastVar[kind]) i = (i + 1 + Math.floor(Math.random() * (list.length - 1))) % list.length;
    lastVar[kind] = i;
    const [, durMs, hitMs] = list[i];
    const rate = VARY[kind] ? 1 + (Math.random() * 2 - 1) * VARY[kind] : 1;
    let when = hitTime - hitMs / 1000 / rate, skip = 0;
    if (when < now) { skip = (now - when) * rate; when = now; }
    const len = durMs / 1000 - skip;
    if (len <= 0.01) return false;
    const vs = voices[kind] || (voices[kind] = []);
    while (vs.length >= VOICES[kind]) { const v = vs.shift(); try { v.g.gain.setTargetAtTime(0, now, 0.012); v.s.stop(now + 0.06); } catch (e) { /* schon zu Ende */ } }
    const s = c.createBufferSource(), g = c.createGain();
    s.buffer = buf; s.playbackRate.value = rate;
    g.gain.value = Math.pow(10, ((MIX[kind] || 0) + (+o.db || 0)) / 20);
    s.connect(g); g.connect(out);
    const v = { s, g }; vs.push(v);
    s.onended = () => { const k = vs.indexOf(v); if (k >= 0) vs.splice(k, 1); try { g.disconnect(); } catch (e) { /* egal */ } };
    try { s.start(when, starts[kind][i] + skip, len + 0.02); } catch (e) { return false; }
    return true;
  }

  function setOn(on) {
    st.on = !!on; write();
    if (out && ctx) out.gain.setTargetAtTime(level(), ctx.currentTime, 0.02);
    if (st.on) unlock(); else stopAll(0.02);
  }
  function setVol(v) {
    st.vol = clamp(+v, st.vol); write();
    if (out && ctx) out.gain.setTargetAtTime(level(), ctx.currentTime, 0.03);
  }
  /* wurde gerade (in diesem Tipp) schon ein Klang angefordert? Dann kein Knopf-Klick dazu */
  const recent = () => (root.performance || Date).now() - asked < 40;

  if (st.on) (root.requestIdleCallback || ((f) => setTimeout(f, 1200)))(() => fetchRaw());

  root.Sfx = { play, setOn, setVol, recent, unlock, stopAll, on: () => st.on, vol: () => st.vol, ready: () => !!(buf && ctx && ctx.state === 'running'),
    state: () => ({ on: st.on, vol: st.vol, ctx: ctx ? ctx.state : 'none', loaded: !!buf, loading: !!loading }) };
})(typeof self !== 'undefined' ? self : this);
