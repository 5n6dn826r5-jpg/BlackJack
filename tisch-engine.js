/* Gemeinsamer Tisch – Regeln und Rundenablauf
   Läuft auf dem Handy, das gerade Dealer ist (Host). Alle anderen bekommen nur den fertigen Zustand.
   Regeln wie im Einzelspiel: 6 Decks, Dealer zieht bis 16, bleibt auf allen 17, Blackjack 3:2,
   Versicherung 2:1 bei Ass, Dealer schaut bei Ass oder Zehn nach Blackjack, Teilen ohne Limit
   (Asse bekommen nach dem Teilen je nur eine Karte), Doppeln auf zwei Karten, auch nach dem Teilen.
   Keine Abhängigkeiten. Browser: window.BJT, Node: require('./tisch-engine.js'). */
(function (root) {
  'use strict';

  const CFG = {
    seats: 4,           // Plätze am Tisch
    betMs: 20000,       // Zeit zum Setzen, startet sobald der erste gesetzt hat
    insMs: 10000,       // Zeit für die Versicherung
    turnMs: 20000,      // Zeit pro Zug, danach steht die Hand automatisch
    settleMs: 4500,     // Ergebnis anzeigen, dann nächste Runde
    awayMs: 30000,      // so lange bleibt ein Platz frei gehalten
    reshuffleBelow: 78, // vor einer Runde neu mischen, wenn weniger Karten übrig sind
    decks: 6
  };

  const RA = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const SU = ['s', 'h', 'd', 'c'];

  /* Karten sind kurze Texte: 'As', '10h', 'Kd'. dec() macht daraus das Format des Spiels. */
  const rank = c => c.slice(0, -1);
  const dec = c => { const s = c.slice(-1); return { r: c.slice(0, -1), s, red: s === 'h' || s === 'd' ? 1 : 0 }; };
  const val = r => r === 'A' ? 11 : (r === 'J' || r === 'Q' || r === 'K') ? 10 : +r;
  function total(cs) {
    let t = 0, a = 0;
    for (const c of cs) { const r = rank(c); t += val(r); if (r === 'A') a++; }
    while (t > 21 && a) { t -= 10; a--; }
    return { t, soft: a > 0 };
  }
  const isBJ = cs => cs.length === 2 && total(cs).t === 21;
  const natural = h => isBJ(h.c) && !h.sp;

  function newShoe(rng, decks) {
    const s = [];
    for (let d = 0; d < decks; d++) for (const su of SU) for (const r of RA) s.push(r + su);
    for (let i = s.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); const t = s[i]; s[i] = s[j]; s[j] = t; }
    return s;
  }

  const lim = st => st.max == null ? Infinity : st.max;
  const stakeOf = s => s.hands.reduce((a, h) => a + h.b, 0) + (s.ins || 0);
  const availOf = s => s.bank - stakeOf(s);
  function seatIx(st, pid) { for (let i = 0; i < st.seats.length; i++) { const s = st.seats[i]; if (s && s.pid === pid) return i; } return -1; }
  const live = st => st.seats.map((s, i) => s && s.inRound ? i : -1).filter(i => i >= 0);
  const ok = () => ({ ok: true });
  const no = e => ({ ok: false, err: e });

  function draw(st, rng) {
    rng = rng || Math.random;
    if (!st.shoe.length) { st.shoe = newShoe(rng, st.cfg.decks); st.ev.push({ k: 'shuffle' }); }
    return st.shoe.pop();
  }

  /* ---------- Tisch anlegen und Plätze ---------- */

  function create(o) {
    const cfg = Object.assign({}, CFG, o.cfg || {});
    return {
      v: 1, code: o.code, epoch: 0, seq: 0, round: 0,
      phase: 'lobby', host: o.host,
      city: o.city || 'berlin', max: o.max == null || o.max === Infinity ? null : o.max,
      cfg, seats: new Array(cfg.seats).fill(null),
      dealer: [], hole: true, turn: null, deadline: null,
      shoe: newShoe(o.rng || Math.random, cfg.decks),
      ev: [], ack: {}, nak: {}
    };
  }

  function join(st, p, now) {
    const i = seatIx(st, p.pid);
    if (i >= 0) { const s = st.seats[i]; s.away = null; if (p.n) s.name = p.n; if (p.bank != null) s.bank = p.bank; st.seq++; return { ok: true, seat: i }; }
    const f = st.seats.indexOf(null);
    if (f < 0) return no('full');
    st.seats[f] = {
      pid: p.pid, name: String(p.n || 'Spieler').slice(0, 16), j: p.j || now, bank: p.bank || 0,
      bet: 0, last: 0, ready: false, away: null, inRound: false, hands: [], ins: 0, insAsk: false, res: null
    };
    st.seq++;
    return { ok: true, seat: f };
  }

  function removeSeat(st, i) { st.seats[i] = null; }

  function leave(st, pid, now, rng) {
    const i = seatIx(st, pid); if (i < 0) return no('noseat');
    const s = st.seats[i];
    st.ev = [];
    if (s.inRound && (st.phase === 'ins' || st.phase === 'play')) {
      s.away = now - st.cfg.awayMs - 1; s.gone = 1;     // Hand wird automatisch zu Ende gespielt, Platz danach frei
      autoResolve(st, now, rng);
    } else if (s.inRound && st.phase === 'settle') {
      s.away = now - st.cfg.awayMs - 1; s.gone = 1;
    } else {
      removeSeat(st, i);
      if (st.phase === 'bet') maybeDeal(st, now, rng);
    }
    st.seq++;
    return ok();
  }

  function away(st, pid, now, rng) {
    const i = seatIx(st, pid); if (i < 0) return false;
    const s = st.seats[i]; if (s.away) return false;
    s.away = now; st.ev = [];
    if (st.phase === 'bet') { s.ready = false; maybeDeal(st, now, rng); }
    autoResolve(st, now, rng);
    st.seq++;
    return true;
  }

  function back(st, pid) {
    const i = seatIx(st, pid); if (i < 0) return false;
    const s = st.seats[i]; if (!s.away || s.gone) return false;
    s.away = null; st.seq++;
    return true;
  }

  /* Neuer Host übernimmt den Tisch mit dem letzten Stand, den er bekommen hat. */
  function takeover(st, pid, now, leftMs, rng) {
    const old = st.host;
    st.host = pid; st.epoch++; st.ev = [];
    const me = seatIx(st, pid); if (me >= 0) st.seats[me].away = null;
    const oi = seatIx(st, old); if (oi >= 0 && old !== pid && !st.seats[oi].away) st.seats[oi].away = now;
    if (st.deadline != null) st.deadline = now + Math.max(leftMs == null ? 0 : leftMs, 4000);
    autoResolve(st, now, rng);
    st.seq++;
  }

  /* ---------- Runde ---------- */

  function enterBet(st, now) {
    st.phase = 'bet'; st.dealer = []; st.hole = true; st.turn = null; st.deadline = null;
    for (let i = 0; i < st.seats.length; i++) {
      const s = st.seats[i]; if (!s) continue;
      if (s.gone || (s.away && now - s.away > st.cfg.awayMs)) { removeSeat(st, i); continue; }
      s.hands = []; s.ins = 0; s.insAsk = false; s.insLost = 0; s.inRound = false; s.ready = false;
      s.bet = s.last && s.last <= lim(st) && s.last <= s.bank ? s.last : 0;
    }
  }

  function maybeDeal(st, now, rng) {
    if (st.phase !== 'bet') return false;
    const present = st.seats.filter(s => s && !s.away);
    const ready = present.filter(s => s.ready && s.bet > 0);
    if (ready.length && ready.length === present.length) { deal(st, now, rng); return true; }
    if (!ready.length) st.deadline = null;
    return false;
  }

  function deal(st, now, rng) {
    rng = rng || Math.random;
    const P = st.seats.map((s, i) => s && s.ready && s.bet > 0 && !s.away ? i : -1).filter(i => i >= 0);
    if (!P.length) { st.deadline = null; return; }
    if (st.shoe.length < st.cfg.reshuffleBelow) { st.shoe = newShoe(rng, st.cfg.decks); st.ev.push({ k: 'shuffle' }); }
    st.round++;
    for (const s of st.seats) if (s) { s.inRound = false; s.ready = false; }
    for (const i of P) {
      const s = st.seats[i];
      s.inRound = true; s.hands = [{ c: [], b: s.bet }]; s.last = s.bet; s.bet = 0; s.ins = 0; s.insAsk = false; s.insLost = 0;
    }
    st.dealer = []; st.hole = true; st.turn = null;
    for (let pass = 0; pass < 2; pass++) {
      for (const i of P) { const c = draw(st, rng); st.seats[i].hands[0].c.push(c); st.ev.push({ k: 'card', s: i, h: 0, c }); }
      const c = draw(st, rng); st.dealer.push(c); st.ev.push({ k: 'card', s: -1, c: pass ? null : c });
    }
    if (rank(st.dealer[0]) === 'A') {
      let any = false;
      for (const i of P) { const s = st.seats[i]; const v = Math.ceil(s.hands[0].b / 2); s.insAsk = !s.away && v > 0 && availOf(s) >= v; any = any || s.insAsk; }
      if (any) { st.phase = 'ins'; st.deadline = now + st.cfg.insMs; return; }
    }
    afterIns(st, now, rng);
  }

  function insDone(st) { return !st.seats.some(s => s && s.insAsk); }

  function afterIns(st, now, rng) {
    for (const s of st.seats) if (s) s.insAsk = false;
    st.turn = null;
    if (val(rank(st.dealer[0])) >= 10 && isBJ(st.dealer)) { st.ev.push({ k: 'dealerBJ' }); return dealerPlay(st, now, rng); }
    for (const i of live(st)) {
      const s = st.seats[i];
      if (s.ins) { s.insLost = 1; st.ev.push({ k: 'insLost', s: i }); }
      if (isBJ(s.hands[0].c)) s.hands[0].done = true;
    }
    st.phase = 'play';
    nextTurn(st, now, rng);
  }

  function nextTurn(st, now, rng) {
    for (const i of live(st)) {
      const s = st.seats[i];
      for (let h = 0; h < s.hands.length; h++) {
        const hd = s.hands[h];
        if (hd.done) continue;
        if (hd.c.length < 2) { const c = draw(st, rng); hd.c.push(c); st.ev.push({ k: 'card', s: i, h, c }); }
        if (total(hd.c).t === 21) { hd.done = true; continue; }
        st.turn = { s: i, h }; st.deadline = now + st.cfg.turnMs;
        if (s.away) { hd.done = true; st.ev.push({ k: 'auto', s: i, h }); continue; }
        return;
      }
    }
    dealerPlay(st, now, rng);
  }

  function dealerPlay(st, now, rng) {
    st.turn = null; st.hole = false; st.ev.push({ k: 'flip' });
    const dBJ = isBJ(st.dealer);
    const drew = !dBJ && live(st).some(i => st.seats[i].hands.some(h => total(h.c).t <= 21 && !natural(h)));
    if (drew) while (total(st.dealer).t < 17) { const c = draw(st, rng); st.dealer.push(c); st.ev.push({ k: 'card', s: -1, c }); }
    settle(st, now);
  }

  function result(h, dealer) {
    const dBJ = isBJ(dealer), d = total(dealer).t, p = total(h.c).t, nat = natural(h);
    if (p > 21) return 'l';
    if (nat && !dBJ) return 'bj';
    if (dBJ && !nat) return 'l';
    if (nat && dBJ) return 'p';
    if (d > 21 || p > d) return 'w';
    if (p === d) return 'p';
    return 'l';
  }

  function settle(st, now) {
    const dBJ = isBJ(st.dealer);
    for (const i of live(st)) {
      const s = st.seats[i];
      let won = 0, back = 0, xp = 0;
      for (const h of s.hands) {
        const r = result(h, st.dealer); h.res = r;
        if (r !== 'l') { back += h.b; if (r === 'w') won += h.b; if (r === 'bj') won += Math.floor(h.b * 1.5); }
        xp += 5 + (r === 'w' ? 10 : r === 'bj' ? 30 : 0) + Math.round(Math.sqrt(h.b) / 2);
      }
      const ins = s.ins || 0, insWon = ins && dBJ ? ins * 2 : 0, insBack = ins && dBJ ? ins : 0;
      const stake = stakeOf(s), pay = back + won + insBack + insWon;
      s.res = { r: st.round, stake, pay, net: pay - stake, xp };
      s.bank += pay - stake;
    }
    st.phase = 'settle'; st.deadline = now + st.cfg.settleMs;
    st.ev.push({ k: 'settle' });
  }

  /* Wer weg ist, entscheidet nicht: Versicherung nein, Zug steht. */
  function autoResolve(st, now, rng) {
    if (st.phase === 'ins') {
      for (const s of st.seats) if (s && s.away && s.insAsk) s.insAsk = false;
      if (insDone(st)) afterIns(st, now, rng);
    }
    if (st.phase === 'play' && st.turn) {
      const s = st.seats[st.turn.s];
      if (!s || s.away) { if (s) { s.hands[st.turn.h].done = true; st.ev.push({ k: 'auto', s: st.turn.s, h: st.turn.h }); } nextTurn(st, now, rng); }
    }
  }

  /* ---------- Aktionen der Spieler ---------- */

  function apply(st, pid, a, d, now, rng) {
    d = d || {}; rng = rng || Math.random;
    const i = seatIx(st, pid);
    if (i < 0) return no('noseat');
    const s = st.seats[i];
    st.ev = [];
    let r;
    switch (a) {
      case 'start':
        if (pid !== st.host) return no('host');
        if (st.phase !== 'lobby') return no('phase');
        enterBet(st, now); r = ok(); break;
      case 'bet': case 'ready': {
        if (st.phase !== 'bet') return no('phase');
        if (s.away) return no('away');
        if (s.ready) return no('ready');
        const amt = d.amt == null ? s.bet : Math.floor(+d.amt);
        const bank = d.bank == null ? s.bank : Math.floor(+d.bank);
        if (!(amt >= 0) || !isFinite(amt)) return no('amt');
        if (amt > lim(st)) return no('max');
        if (!(bank >= 0)) return no('bank');
        if (amt > bank) return no('bank');
        if (a === 'ready' && amt <= 0) return no('amt');
        s.bank = bank; s.bet = amt;
        if (a === 'ready') {
          s.ready = true;
          if (st.deadline == null) st.deadline = now + st.cfg.betMs;
          maybeDeal(st, now, rng);
        }
        r = ok(); break;
      }
      case 'ins': {
        if (st.phase !== 'ins' || !s.insAsk) return no('phase');
        s.insAsk = false;
        if (d.yes) { const v = Math.ceil(s.hands[0].b / 2); if (availOf(s) >= v) { s.ins = v; st.ev.push({ k: 'ins', s: i, v }); } }
        if (insDone(st)) afterIns(st, now, rng);
        r = ok(); break;
      }
      case 'hit': case 'stand': case 'double': case 'split': {
        if (st.phase !== 'play') return no('phase');
        if (!st.turn || st.turn.s !== i) return no('turn');
        if (d.h != null && d.h !== st.turn.h) return no('turn');
        const hi = st.turn.h, h = s.hands[hi];
        if (a === 'hit') {
          const c = draw(st, rng); h.c.push(c); st.ev.push({ k: 'card', s: i, h: hi, c });
          const t = total(h.c).t;
          if (t > 21) { h.done = true; st.ev.push({ k: 'bust', s: i, h: hi }); }
          else if (t === 21) h.done = true;
          if (h.done) nextTurn(st, now, rng); else st.deadline = now + st.cfg.turnMs;
        } else if (a === 'stand') {
          h.done = true; nextTurn(st, now, rng);
        } else if (a === 'double') {
          if (h.c.length !== 2) return no('cards');
          if (availOf(s) < h.b) return no('bank');
          h.b *= 2; h.d = 1;
          const c = draw(st, rng); h.c.push(c); st.ev.push({ k: 'card', s: i, h: hi, c });
          if (total(h.c).t > 21) st.ev.push({ k: 'bust', s: i, h: hi });
          h.done = true; nextTurn(st, now, rng);
        } else {
          if (!(h.c.length === 2 && val(rank(h.c[0])) === val(rank(h.c[1])))) return no('pair');
          if (availOf(s) < h.b) return no('bank');
          const n = { c: [h.c.pop()], b: h.b, sp: 1 }; h.sp = 1;
          s.hands.splice(hi + 1, 0, n);
          st.ev.push({ k: 'split', s: i, h: hi });
          let c = draw(st, rng); h.c.push(c); st.ev.push({ k: 'card', s: i, h: hi, c });
          c = draw(st, rng); n.c.push(c); st.ev.push({ k: 'card', s: i, h: hi + 1, c });
          if (rank(h.c[0]) === 'A') { h.done = true; n.done = true; nextTurn(st, now, rng); }
          else if (total(h.c).t === 21) { h.done = true; nextTurn(st, now, rng); }
          else st.deadline = now + st.cfg.turnMs;
        }
        r = ok(); break;
      }
      default: return no('action');
    }
    st.seq++;
    return r;
  }

  /* Uhr: abgelaufene Zeiten, Plätze von Leuten, die weg sind. Gibt true zurück, wenn sich etwas geändert hat. */
  function tick(st, now, rng) {
    rng = rng || Math.random;
    const seq0 = st.seq; let ch = false;
    st.ev = [];
    if (st.phase === 'lobby' || st.phase === 'bet') {
      for (let i = 0; i < st.seats.length; i++) {
        const s = st.seats[i];
        if (s && s.pid !== st.host && (s.gone || (s.away && now - s.away > st.cfg.awayMs))) { removeSeat(st, i); ch = true; }
      }
      if (ch && st.phase === 'bet') maybeDeal(st, now, rng);
    }
    if (st.deadline != null && now >= st.deadline) {
      ch = true;
      if (st.phase === 'bet') { deal(st, now, rng); if (st.phase === 'bet') st.deadline = null; }
      else if (st.phase === 'ins') afterIns(st, now, rng);
      else if (st.phase === 'play' && st.turn) {
        const s = st.seats[st.turn.s];
        if (s) { s.hands[st.turn.h].done = true; st.ev.push({ k: 'timeout', s: st.turn.s, h: st.turn.h }); }
        nextTurn(st, now, rng);
      } else if (st.phase === 'settle') enterBet(st, now);
      else st.deadline = null;
    }
    const p0 = st.phase, t0 = JSON.stringify(st.turn);
    autoResolve(st, now, rng);
    if (st.phase !== p0 || JSON.stringify(st.turn) !== t0) ch = true;
    if (ch && st.seq === seq0) st.seq++;
    return ch;
  }

  /* Was darf dieser Spieler gerade tun? Für die Knöpfe. */
  function can(st, pid) {
    const i = seatIx(st, pid), s = i >= 0 ? st.seats[i] : null;
    const out = { seat: i, bet: false, ins: false, hit: false, stand: false, double: false, split: false, start: false };
    if (!s) return out;
    out.start = st.phase === 'lobby' && pid === st.host;
    out.bet = st.phase === 'bet' && !s.ready && !s.away;
    out.ins = st.phase === 'ins' && s.insAsk;
    if (st.phase === 'play' && st.turn && st.turn.s === i) {
      const h = s.hands[st.turn.h];
      out.hit = out.stand = true;
      out.double = h.c.length === 2 && availOf(s) >= h.b;
      out.split = h.c.length === 2 && val(rank(h.c[0])) === val(rank(h.c[1])) && availOf(s) >= h.b;
    }
    return out;
  }

  const api = {
    CFG, create, join, leave, away, back, takeover, apply, tick, can,
    total, isBJ, natural, dec, rank, val, stakeOf, availOf, seatIx, result, newShoe, lim
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BJT = api;
})(typeof self !== 'undefined' ? self : this);
