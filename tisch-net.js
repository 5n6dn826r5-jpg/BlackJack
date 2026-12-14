/* Gemeinsamer Tisch – Verbindung zwischen den Handys
   Ein Handy ist Host (Dealer): es rechnet mit tisch-engine.js und schickt nach jeder Änderung den ganzen Tisch.
   Die anderen schicken nur ihre Züge. Fällt der Host weg, übernimmt der Spieler, der am längsten am Tisch sitzt.
   Chips bucht jedes Handy selbst über ledgerStep(): Einsatz beim Austeilen ab, Auszahlung am Rundenende dazu,
   jede Runde genau einmal, auch wenn Nachrichten doppelt oder spät kommen.
   Transporte: SupabaseTransport (echt), ChannelTransport (Browser-Tabs, zum Testen), MemoryHub (Node-Tests). */
(function (root) {
  'use strict';
  const E = root.BJT || (typeof require === 'function' ? require('./tisch-engine.js') : null);

  const NET = {
    hbMs: 2000,      // Lebenszeichen und Zustand mindestens so oft
    deadMs: 7000,    // so lange still = weg
    loopMs: 250,
    resendMs: 1500,  // Zug ohne Bestätigung erneut schicken
    tries: 5,
    probeMs: 1500,   // beim Eröffnen kurz lauschen, ob der Code schon benutzt wird
    joinWaitMs: 6000,
    gapMs: 3500,     // so große Lücke in der eigenen Uhr = Handy war im Hintergrund
    resyncMs: 2500,
    phraseMs: 2000
  };
  const SB_LIB = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.119.2/dist/umd/supabase.js';

  const realClock = {
    now: () => Date.now(),
    setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: id => clearTimeout(id),
    setInterval: (f, ms) => setInterval(f, ms), clearInterval: id => clearInterval(id)
  };

  /* Ist Zustand a neuer als b? Höhere Epoche (Host-Wechsel) gewinnt, bei Gleichstand mit zwei Hosts
     gewinnt der, der länger am Tisch sitzt, sonst die höhere Nummer. */
  function hostKey(st) { const s = st.seats.find(x => x && x.pid === st.host); return [s ? s.j : Infinity, String(st.host)]; }
  function newer(a, b) {
    if (!b) return true;
    if (a.code !== b.code) return true;
    if (a.epoch !== b.epoch) return a.epoch > b.epoch;
    if (a.host !== b.host) { const x = hostKey(a), y = hostKey(b); return x[0] !== y[0] ? x[0] < y[0] : x[1] < y[1]; }
    return a.seq > b.seq;
  }

  /* Chips eines Spielers. L merkt sich die letzte Runde: {code, round, paid, done}. Gibt delta zurück. */
  function ledgerStep(L, st, pid) {
    L = L ? Object.assign({}, L) : { code: null, round: 0, paid: 0, done: true };
    let delta = 0, info = null;
    const i = E.seatIx(st, pid); if (i < 0) return { L, delta, info };
    const s = st.seats[i];
    if (!L.done && L.code === st.code && s.res && s.res.r === L.round) {
      delta += s.res.pay; L.done = true; info = { settled: s.res };
    }
    if (s.inRound && st.round) {
      if (L.code !== st.code || L.round !== st.round) {
        if (!L.done && L.paid) info = Object.assign(info || {}, { lost: { round: L.round, paid: L.paid } });
        L = { code: st.code, round: st.round, paid: 0, done: false };
      }
      const stake = E.stakeOf(s);
      if (!L.done && stake > L.paid) { delta -= stake - L.paid; L.paid = stake; }
      if (!L.done && s.res && s.res.r === st.round) { delta += s.res.pay; L.done = true; info = Object.assign(info || {}, { settled: s.res }); }
    }
    return { L, delta, info };
  }

  function validSnap(s) {
    return s && typeof s === 'object' && typeof s.code === 'string' && Array.isArray(s.seats) && s.seats.length <= 8 &&
      Array.isArray(s.dealer) && Array.isArray(s.shoe) && typeof s.seq === 'number' && typeof s.epoch === 'number';
  }

  class Table {
    /* o: {transport, pid, name, bank(), clock?, rng?, net?, cfg?, ledger?, on:{state, chips, ledger, say, status, error, role}} */
    constructor(o) {
      this.o = o; this.T = o.transport; this.pid = o.pid; this.name = o.name || 'Spieler';
      this.net = Object.assign({}, NET, o.net || {});
      this.clk = o.clock || realClock; this.rng = o.rng || Math.random;
      this.role = 'none'; this.st = null; this.code = null; this.j = null;
      this.seen = {}; this.dead = {}; this.pend = []; this.nid = 1; this.lastNak = 0;
      this.L = o.ledger || null; this.timer = null; this.lastLoop = 0; this.lastSend = 0; this.lastHello = 0;
      this.electAt = 0; this.localDeadline = null; this.resyncUntil = 0; this.sentSeq = -1; this.emitKey = '';
      this.probing = false; this.heard = false; this.full = false; this.closed = false; this.lastSay = 0;
    }
    now() { return this.clk.now(); }
    sleep(ms) { return new Promise(r => this.clk.setTimeout(r, ms)); }
    _on(name, ...a) { const f = this.o.on && this.o.on[name]; if (f) { try { f(...a); } catch (e) { if (typeof console !== 'undefined') console.error(e); } } }
    _bank() { const b = this.o.bank ? this.o.bank() : 0; return isFinite(b) ? Math.floor(b) : 1e15; }
    _setRole(r) { if (this.role !== r) { this.role = r; this._on('role', r); } }

    /* ---------- Tisch eröffnen / beitreten / verlassen ---------- */

    async create(opt) {
      opt = opt || {};
      for (let k = 0; k < 6; k++) {
        const code = opt.code || String(1000 + Math.floor(this.rng() * 9000));
        this.code = code; this.probing = true; this.heard = false;
        await this.T.open(code, m => this._msg(m), (s, e) => this._on('status', s, e));
        await this.sleep(this.net.probeMs);
        this.probing = false;
        if (!this.heard) {
          this.j = this.now();
          this.st = E.create({ code, host: this.pid, city: opt.city, max: opt.max, cfg: this.o.cfg, rng: this.rng });
          E.join(this.st, { pid: this.pid, n: this.name, j: this.j, bank: this._bank() }, this.now());
          this._setRole('host'); this._start(); this._changed(true);
          return code;
        }
        await this.T.close();
        if (opt.code) throw new Error('taken');
      }
      throw new Error('nocode');
    }

    async join(code) {
      this.code = String(code); this.j = this.now(); this.full = false;
      await this.T.open(this.code, m => this._msg(m), (s, e) => this._on('status', s, e));
      this._setRole('client'); this._start(); this._hello();
      const t0 = this.now();
      while (this.now() - t0 < this.net.joinWaitMs) {
        if (this.full) { await this.leave(); return 'full'; }
        if (this.st && E.seatIx(this.st, this.pid) >= 0) return 'ok';
        if (this.now() - this.lastHello > 1500) this._hello();
        await this.sleep(100);
      }
      await this.leave();
      return 'notfound';
    }

    async leave() {
      if (this.closed) return;
      this.closed = true;
      const now = this.now();
      if (this.role === 'host' && this.st) {
        // Übergabe: der nächste, der noch da ist, wird sofort Host
        const alive = this.st.seats.filter(s => s && s.pid !== this.pid && !s.away && now - (this.seen[s.pid] || 0) <= this.net.deadMs)
          .sort((a, b) => a.j - b.j || (a.pid < b.pid ? -1 : 1));
        E.leave(this.st, this.pid, now, this.rng);
        if (alive.length) { this.st.host = alive[0].pid; this.st.epoch++; this.st.seq++; this._snap(); }
      }
      this._send({ t: 'bye' });
      this._stop();
      await this.sleep(200);
      try { await this.T.close(); } catch (e) { /* egal */ }
      this._setRole('none');
    }

    /* Zug machen. Host rechnet sofort, alle anderen schicken an den Host und warten auf die Bestätigung. */
    act(a, d) {
      if (!this.st || this.closed) return { ok: false, err: 'offline' };
      d = Object.assign({}, d || {});
      if ((a === 'bet' || a === 'ready') && d.bank == null) d.bank = this._bank();
      if (this.role === 'host') {
        const r = E.apply(this.st, this.pid, a, d, this.now(), this.rng);
        if (!r.ok) this._on('error', r.err, a);
        this._changed();
        return r;
      }
      const id = this.nid++;
      const p = { id, a, d, at: this.now(), n: 1 };
      this.pend.push(p);
      this._send({ t: 'act', id, a, d });
      return { ok: true, pending: true };
    }
    busy() { return this.pend.length > 0; }

    say(p) {
      const now = this.now(); if (now - this.lastSay < this.net.phraseMs) return false;
      this.lastSay = now; this._send({ t: 'say', p }); this._on('say', this.pid, p); return true;
    }

    /* Restzeit für die Anzeige (eigene Uhr). */
    left() {
      if (!this.st || this.st.deadline == null) return null;
      const dl = this.role === 'host' ? this.st.deadline : this.localDeadline;
      return dl == null ? null : Math.max(0, dl - this.now());
    }

    /* ---------- Nachrichten ---------- */

    _send(m) { if (!this.code) return; m.f = this.pid; m.c = this.code; this.lastSend = this.now(); try { this.T.send(m); } catch (e) { /* nächstes Lebenszeichen holt es nach */ } }
    _hello() { this.lastHello = this.now(); this._send({ t: 'hello', n: this.name, j: this.j, bank: this._bank() }); }
    _snap() { const st = this.st; if (!st) return; const left = st.deadline == null ? null : Math.max(0, st.deadline - this.now()); this._send({ t: 'snap', s: st, left }); }

    _msg(m) {
      try {
        if (!m || typeof m !== 'object' || m.c !== this.code || m.f === this.pid || typeof m.f !== 'string') return;
        if (this.probing) { this.heard = true; return; }
        if (this.closed) return;
        const now = this.now();
        this.seen[m.f] = now; delete this.dead[m.f];
        switch (m.t) {
          case 'snap': this._gotSnap(m); break;
          case 'hello': if (this.role === 'host') this._hostHello(m); break;
          case 'hb': break;
          case 'act': if (this.role === 'host') this._hostAct(m); break;
          case 'full': if (m.to === this.pid) this.full = true; break;
          case 'say': if (typeof m.p === 'string' || typeof m.p === 'number') this._on('say', m.f, m.p); break;
          case 'bye':
            this.seen[m.f] = 0;
            if (this.role === 'host' && this.st && E.seatIx(this.st, m.f) >= 0) { E.leave(this.st, m.f, now, this.rng); this._changed(); }
            break;
        }
      } catch (e) { if (typeof console !== 'undefined') console.error('Tisch-Nachricht', e); }
    }

    _hostHello(m) {
      const st = this.st, now = this.now();
      if (E.seatIx(st, m.f) < 0) {
        const r = E.join(st, { pid: m.f, n: m.n, j: m.j || now, bank: m.bank }, now);
        if (!r.ok) { this._send({ t: 'full', to: m.f }); return; }
      } else E.back(st, m.f);
      this._changed(true);
    }

    _hostAct(m) {
      const st = this.st, now = this.now();
      if (typeof m.id !== 'number' || typeof m.a !== 'string') return;
      if (m.id <= (st.ack[m.f] || 0)) { if (now - this.lastSend > 300) this._snap(); return; } // schon erledigt, Bestätigung kam nicht an
      const r = E.apply(st, m.f, m.a, m.d || {}, now, this.rng);
      st.ack[m.f] = m.id;
      if (!r.ok) { st.nak[m.f] = [m.id, r.err]; st.seq++; }
      this._changed(true);
    }

    _gotSnap(m) {
      const s = m.s, now = this.now();
      if (!validSnap(s) || s.code !== this.code) return;
      if (m.f === s.host) this.seen[s.host] = now;
      if (this.st && !newer(s, this.st)) return;
      if (this.role === 'host' && s.host !== this.pid) this._setRole('client');       // anderer Host ist neuer: abgeben
      if (s.host === this.pid && this.role !== 'host') {                               // Übergabe an mich
        if (s.deadline != null) s.deadline = now + Math.max(m.left || 0, 3000);
        this.st = s; this._setRole('host'); this.electAt = 0; this.dead = {};
        this._changed(true); return;
      }
      this.st = s;
      this.localDeadline = m.left == null ? null : now + m.left;
      this.electAt = 0; this.dead = {};
      const ack = (s.ack && s.ack[this.pid]) || 0;
      this.pend = this.pend.filter(p => p.id > ack);
      if (this.nid <= ack) this.nid = ack + 1;
      const nak = s.nak && s.nak[this.pid];
      if (nak && nak[0] > this.lastNak) { this.lastNak = nak[0]; if (nak[0] === ack) this._on('error', nak[1]); }
      if (E.seatIx(s, this.pid) < 0 && !this.closed && this.role === 'client' && now - this.lastHello > 1500) this._hello();
      this._emit();
    }

    _changed(force) {
      if (!this.st) return;
      if (force || this.st.seq !== this.sentSeq) { this.sentSeq = this.st.seq; this._snap(); this._emit(); }
    }

    _emit() {
      const st = this.st, key = st.epoch + ':' + st.seq;
      if (key === this.emitKey) return;
      const prev = this.emitKey; this.emitKey = key;
      const r = ledgerStep(this.L, st, this.pid);
      if (JSON.stringify(r.L) !== JSON.stringify(this.L)) { this.L = r.L; this._on('ledger', this.L); }
      if (r.delta) this._on('chips', r.delta, r.info);
      const anim = prev === st.epoch + ':' + (st.seq - 1);
      this._on('state', st, { anim, me: this.pid, role: this.role, left: this.left(), info: r.info });
    }

    /* ---------- Uhr ---------- */

    _start() { if (!this.timer) { this.lastLoop = this.now(); this.timer = this.clk.setInterval(() => this._loop(), this.net.loopMs); } }
    _stop() { if (this.timer) { this.clk.clearInterval(this.timer); this.timer = null; } }

    _loop() {
      if (this.closed || !this.code) return;
      const now = this.now(), N = this.net;
      if (now - this.lastLoop > N.gapMs) {
        // Handy war im Hintergrund: erst zuhören, dann wieder mitmachen
        for (const k in this.seen) this.seen[k] = now;
        this.resyncUntil = now + N.resyncMs;
        if (this.role === 'client' && this.st) this.seen[this.st.host] = now;
        this._hello();
      }
      this.lastLoop = now;
      if (this.role === 'host') {
        if (now < this.resyncUntil) return;
        const st = this.st;
        for (const s of st.seats) {
          if (!s || s.pid === this.pid) continue;
          const alive = now - (this.seen[s.pid] || 0) <= N.deadMs;
          if (!alive && !s.away) E.away(st, s.pid, now, this.rng);
          else if (alive && s.away && !s.gone) E.back(st, s.pid);
        }
        E.tick(st, now, this.rng);
        this._changed();
        if (now - this.lastSend >= N.hbMs) this._snap();
      } else if (this.role === 'client') {
        for (const p of this.pend.slice()) {
          if (now - p.at < N.resendMs) continue;
          if (p.n >= N.tries) { this.pend.splice(this.pend.indexOf(p), 1); this._on('error', 'timeout', p.a); continue; }
          p.n++; p.at = now; this._send({ t: 'act', id: p.id, a: p.a, d: p.d });
        }
        if (now - this.lastSend >= N.hbMs) this._send({ t: 'hb', n: this.name, j: this.j });
        if (this.st && now >= this.resyncUntil) this._watchHost(now);
      }
    }

    _watchHost(now) {
      const st = this.st, N = this.net;
      if (now - (this.seen[st.host] || 0) <= N.deadMs) { this.electAt = 0; return; }
      this.dead[st.host] = true;
      const c = st.seats.filter(s => s && !this.dead[s.pid] && (s.pid === this.pid || now - (this.seen[s.pid] || 0) <= N.deadMs))
        .sort((a, b) => a.j - b.j || (a.pid < b.pid ? -1 : 1));
      if (!c.length) return;
      if (c[0].pid === this.pid) {
        const left = this.localDeadline == null ? null : Math.max(0, this.localDeadline - now);
        E.takeover(st, this.pid, now, left, this.rng);
        this._setRole('host'); this.electAt = 0; this.dead = {};
        this._on('status', 'HOST');
        this._changed(true);
        return;
      }
      if (!this.electAt) this.electAt = now;
      else if (now - this.electAt > N.deadMs) { this.dead[c[0].pid] = true; this.electAt = now; }
    }
  }

  /* ---------- Transporte ---------- */

  /* Echte Verbindung über Supabase Realtime (Broadcast). Lädt die Bibliothek erst, wenn sie gebraucht wird. */
  function loadSupabase(src) {
    if (root.supabase && root.supabase.createClient) return Promise.resolve(root.supabase);
    return new Promise((res, rej) => {
      const s = document.createElement('script'); s.src = src || SB_LIB; s.async = true;
      s.onload = () => root.supabase && root.supabase.createClient ? res(root.supabase) : rej(new Error('nolib'));
      s.onerror = () => rej(new Error('load'));
      document.head.appendChild(s);
    });
  }

  class SupabaseTransport {
    constructor(o) { this.url = o.url; this.key = o.key; this.lib = o.lib || null; this.src = o.src; this.client = null; this.ch = null; this.timeoutMs = o.timeoutMs || 12000; }
    async open(code, onMsg, onStatus) {
      const lib = this.lib || await loadSupabase(this.src);
      if (!this.client) this.client = lib.createClient(this.url, this.key, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        realtime: { params: { eventsPerSecond: 30 } }
      });
      if (this.ch) await this.close();
      const ch = this.client.channel('bj-tisch-' + code, { config: { broadcast: { self: false, ack: false } } });
      ch.on('broadcast', { event: 'm' }, e => onMsg(e && e.payload));
      this.ch = ch;
      await new Promise((res, rej) => {
        let first = true;
        const t = setTimeout(() => { if (first) { first = false; rej(new Error('TIMED_OUT')); } }, this.timeoutMs);
        ch.subscribe((status, err) => {
          if (onStatus) onStatus(status, err);
          if (!first) return;
          if (status === 'SUBSCRIBED') { first = false; clearTimeout(t); res(); }
          else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') { first = false; clearTimeout(t); rej(err || new Error(status)); }
        });
      });
    }
    send(m) { if (!this.ch) return; const p = this.ch.send({ type: 'broadcast', event: 'm', payload: m }); if (p && p.catch) p.catch(() => {}); }
    async close() { const ch = this.ch; this.ch = null; if (ch && this.client) { try { await this.client.removeChannel(ch); } catch (e) { /* egal */ } } }
  }

  /* Mehrere Tabs im selben Browser, ohne Internet. Nur zum Testen. */
  class ChannelTransport {
    open(code, onMsg, onStatus) { this.bc = new BroadcastChannel('bj-tisch-' + code); this.bc.onmessage = e => onMsg(e.data); if (onStatus) onStatus('SUBSCRIBED'); return Promise.resolve(); }
    send(m) { if (this.bc) { try { this.bc.postMessage(m); } catch (e) { /* egal */ } } }
    close() { if (this.bc) this.bc.close(); this.bc = null; return Promise.resolve(); }
  }

  /* Simuliertes Netz für Node-Tests: Verzögerung, Verlust, doppelte Nachrichten, Handy im Hintergrund. */
  class MemoryHub {
    constructor(o) { o = o || {}; this.clock = o.clock; this.rng = o.rng || Math.random; this.lat = o.latency || [20, 300]; this.drop = o.drop || 0; this.dup = o.dup || 0; this.ports = new Set(); this.sent = 0; }
    transport() {
      const hub = this;
      const port = {
        up: false, paused: false, code: null, onMsg: null,
        open(code, onMsg, onStatus) {
          port.code = code; port.onMsg = onMsg; port.up = true; hub.ports.add(port);
          return new Promise(r => hub.clock.setTimeout(() => { if (onStatus) onStatus('SUBSCRIBED'); r(); }, 30));
        },
        send(m) {
          if (!port.up || port.paused) return;
          const raw = JSON.stringify(m); hub.sent++;
          for (const p of hub.ports) if (p !== port && p.up && p.code === port.code) hub._deliver(p, raw);
        },
        close() { port.up = false; hub.ports.delete(port); return Promise.resolve(); }
      };
      return port;
    }
    _deliver(p, raw) {
      if (this.rng() < this.drop) return;
      const n = this.rng() < this.dup ? 2 : 1;
      for (let k = 0; k < n; k++) {
        const ms = this.lat[0] + this.rng() * (this.lat[1] - this.lat[0]);
        this.clock.setTimeout(() => { if (p.up && !p.paused && p.onMsg) p.onMsg(JSON.parse(raw)); }, ms);
      }
    }
  }

  const api = { NET, SB_LIB, Table, ledgerStep, newer, SupabaseTransport, ChannelTransport, MemoryHub, loadSupabase };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BJNet = api;
})(typeof self !== 'undefined' ? self : this);
