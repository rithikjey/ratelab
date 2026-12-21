function compile(p) {
  const names = Object.keys(p.stations || {});
  if (!names.length) throw new Error('The line has no stations.');
  const ix = Object.fromEntries(names.map((n, i) => [n, i]));
  const need = (n, where) => {
    if (!(n in ix)) throw new Error(where + ' names a station that does not exist: "' + n + '"');
    return ix[n];
  };
  const inRoute = new Set();
  const walk = r => r.forEach(x => typeof x === 'string' ? inRoute.add(x) : x.parallel.forEach(walk));
  walk(p.routing || []);
  const st = names.map(n => {
    const s = p.stations[n];
    const t = (s.t || []).map(Number);
    if (t.length !== 3 || t.some(x => !(x >= 0)) || t[0] > t[1] || t[1] > t[2])
      throw new Error('Station "' + n + '": times must be min ≤ typical ≤ max, in minutes.');
    if (!(s.n >= 1)) throw new Error('Station "' + n + '": needs at least 1 machine or worker.');
    if (s.yield != null && !(s.yield > 0 && s.yield <= 1)) throw new Error('Station "' + n + '": yield must be between 0 and 1.');
    if (s.yield != null && s.yield < 1 && s.on_fail == null && s.fail_back_to == null) throw new Error('Station "' + n + '": has a yield but no rework station.');
    if (s.fail_back_to != null && !inRoute.has(s.fail_back_to)) throw new Error('Station "' + n + '": failed units can only go back to a station on the main flow.');
    return {
      nm: n, n: Math.round(s.n), t, mt: +s.mtbf || 0, mr: +s.mttr || 0, bt: Math.max(1, Math.round(s.batch || 1)),
      y: s.yield == null ? null : +s.yield, f: s.on_fail == null ? null : need(s.on_fail, 'Station "' + n + '" rework'),
      bk: s.fail_back_to == null ? null : need(s.fail_back_to, 'Station "' + n + '" send-back'),
      man: !!s.manual, cap: +s.capex_k || 0, hc: s.heads == null ? 1 : +s.heads,
      setup: +s.setup_min || 0, mv: +s.move_min || 0, buf: inRoute.has(n) ? Math.max(0, Math.round(+s.buffer || 0)) : 0
    };
  });
  const route = r => r.map(x => typeof x === 'string' ? need(x, 'Routing') : { p: x.parallel.map(route) });
  const cal = p.calendar || {};
  const prods = (p.products || []).filter(x => +x.share > 0).map(x => ({
    nm: x.name, share: +x.share, f: +x.time_factor || 1,
    sf: Object.fromEntries(Object.entries(x.station_factors || {}).map(([k, v]) => [need(k, 'Product "' + x.name + '"'), +v]))
  }));
  const tot = prods.reduce((a, x) => a + x.share, 0);
  prods.forEach(x => { x.share /= tot || 1; });
  const shifts = Math.max(1, Math.round(+cal.shifts || 0)) || null;
  const c = {
    st, route: route(p.routing || []),
    sh: (p.shortages || []).map(h => ({ nm: h.name, m: +h.mtbf_h, d: +h.dur_h, b: h.blocks.map(b => need(b, 'Shortage')) })),
    H: +p.hours_per_day, days: +p.days_per_month, wip: Math.round(+p.wip_cap), target: +p.target_per_month,
    learning: p.learning ? { f: +p.learning.first_unit_factor, r: +p.learning.rate } : null,
    prods, mixBatch: Math.max(1, Math.round(+p.mix_batch || 1)),
    shifts: shifts || 1, staff: Array.isArray(cal.shift_staffing) ? cal.shift_staffing.map(v => Math.min(1, Math.max(0, +v > 1 ? +v / 100 : +v))) : null,
    abs: Math.min(0.5, Math.max(0, (+cal.absenteeism_pct || 0) / 100))
  };
  if (!c.route.length) throw new Error('Routing is empty.');
  if (!(c.H > 0 && c.H <= 24)) throw new Error('Hours per day must be between 1 and 24.');
  if (!(c.days > 2)) throw new Error('Days per month must be more than 2.');
  if (!(c.target > 0)) throw new Error('Target per month must be above 0.');
  st.forEach(s => { if (s.bt > c.wip) throw new Error('Station "' + s.nm + '": batch size is larger than the WIP cap, so the line would lock up.'); });
  st.forEach(s => { if (s.buf && s.buf < s.bt) throw new Error('Station "' + s.nm + '": the space in front must hold at least one batch.'); });
  return c;
}

function sim(c, months, dual, learn, warmDays, demand) {
  const H = c.H, mpm = c.days * H * 60, hor = months * mpm, warm = warmDays * H * 60;
  let now = 0;
  const hp = [];
  const push = (t, f) => {
    hp.push({ t, f });
    let i = hp.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (hp[p].t <= hp[i].t) break; [hp[p], hp[i]] = [hp[i], hp[p]]; i = p; }
  };
  const pop = () => {
    const top = hp[0], last = hp.pop();
    if (hp.length) {
      hp[0] = last; let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < hp.length && hp[l].t < hp[m].t) m = l;
        if (r < hp.length && hp[r].t < hp[m].t) m = r;
        if (m === i) break;
        [hp[m], hp[i]] = [hp[i], hp[m]]; i = m;
      }
    }
    return top;
  };
  const S = c.st.map((s, i) => Object.assign({}, s, { id: i, free: s.n, off: 0, offT: 0, offSince: 0, q: [], blk: 0, busy: 0, down: 0, done: 0, inMove: 0, blocked: [], lastProd: null }));
  const tri = (a, m, b) => {
    if (b === a) return a;
    const u = Math.random(), k = (m - a) / (b - a);
    return u < k ? a + Math.sqrt(u * (b - a) * (m - a)) : b - Math.sqrt((1 - u) * (b - a) * (b - m));
  };
  const ex = m => -Math.log(1 - Math.random()) * m;
  const L = learn ? (c.learning || { f: 3, r: 0.85 }) : null;
  const lb = L ? Math.log2(L.r) : 0;
  const g = new Array(months).fill(0);
  const cnt = () => now >= warm;
  let wip = 0, released = 0, allowed = Infinity, flow = 0, nFlow = 0, curTok = null;
  let mixLeft = 0, mixProd = 0;

  function prodFactor(s, prod) {
    if (prod == null) return 1;
    const P = c.prods[prod];
    return P.sf[s.id] != null ? P.sf[s.id] : P.f;
  }
  function ptime(s, prod) {
    let t = tri(s.t[0], s.t[1], s.t[2]) * prodFactor(s, prod);
    if (L && s.man) t *= Math.max(1, L.f * Math.pow(s.done / s.n + 1, lb));
    return t;
  }
  function freeServer(s, pt) {
    if (s.mt && Math.random() < pt / (s.mt * 60)) {
      const d = ex(s.mr * 60);
      if (cnt()) s.down += d;
      push(now + d, () => { s.free++; tryStart(s); });
    } else { s.free++; tryStart(s); }
  }
  function arrive(st, j, start) {
    if (st.mv) { st.inMove++; push(now + st.mv, () => { st.inMove--; st.q.push(j); tryStart(st); }); }
    else { st.q.push(j); if (start) tryStart(st); }
  }
  function pullBlocked(st) {
    while (st.blocked.length && (!st.buf || st.q.length + st.inMove < st.buf)) {
      const b = st.blocked.shift();
      arrive(st, b.j, false);
      if (--b.tok.n === 0) freeServer(b.tok.s, b.tok.pt);
    }
  }
  function tryStart(s) {
    while (s.free - s.off > 0 && !s.blk && s.q.length >= s.bt) {
      const jobs = s.q.splice(0, s.bt);
      s.free--;
      const prod = jobs[0].prod;
      let pt = ptime(s, prod);
      if (s.setup && s.lastProd != null && prod !== s.lastProd) pt += s.setup;
      s.lastProd = prod;
      push(now + pt, () => {
        s.done++;
        if (cnt()) s.busy += pt;
        const tok = { s, n: 0, pt }, prev = curTok;
        curTok = tok;
        jobs.forEach(j => fin(s, j));
        curTok = prev;
        if (tok.n === 0) freeServer(s, pt);
      });
      pullBlocked(s);
    }
  }
  function enq(i, j) {
    const st = S[i];
    if (curTok && st.buf && st.q.length + st.inMove >= st.buf) { curTok.n++; st.blocked.push({ j, tok: curTok }); return; }
    arrive(st, j, true);
  }
  function jumpBack(j, target) {
    const idx = j.path.indexOf(target);
    if (idx >= 0) { j.i = idx - 1; adv(j); return true; }
    return false;
  }
  function fin(s, j) {
    if (j.back != null && j.back !== s.id && S[j.back].f === s.id) {
      const b = j.back; j.back = null;
      if (j.toBk != null) { const t = j.toBk; j.toBk = null; if (jumpBack(j, t)) return; }
      enq(b, j); return;
    }
    if (s.y != null && Math.random() > s.y) {
      if (s.f != null && s.f !== s.id) { j.back = s.id; j.toBk = s.bk; enq(s.f, j); return; }
      if (s.bk != null && jumpBack(j, s.bk)) return;
      enq(s.id, j); return;
    }
    adv(j);
  }
  function adv(j) {
    j.i++;
    if (j.i >= j.path.length) {
      if (j.par) { if (--j.par.pend === 0) adv(j.par); }
      else { wip--; if (cnt()) { g[Math.min(months - 1, Math.floor(now / mpm))]++; flow += now - j.t0; nFlow++; } rel(); }
      return;
    }
    const step = j.path[j.i];
    if (typeof step === 'number') enq(step, j);
    else { j.pend = step.p.length; step.p.forEach(b => adv({ path: b, i: -1, par: j, prod: j.prod })); }
  }
  function nextProd() {
    if (!c.prods.length) return null;
    if (mixLeft <= 0) {
      let u = Math.random(), k = 0;
      while (k < c.prods.length - 1 && u > c.prods[k].share) { u -= c.prods[k].share; k++; }
      mixProd = k; mixLeft = c.mixBatch;
    }
    mixLeft--;
    return mixProd;
  }
  function rel() {
    const prev = curTok; curTok = null;
    while (wip < c.wip && released < allowed) { wip++; released++; adv({ path: c.route, i: -1, t0: now, prod: nextProd() }); }
    curTok = prev;
  }
  if (demand && demand.length) {
    allowed = 0;
    const lead = 2 * H * 60;
    for (let m = 0; m <= months; m++) {
      const n = Math.max(0, Math.round(demand[Math.min(m, demand.length - 1)]));
      for (let k = 0; k < n; k++) push(Math.max(0, m * mpm + (k + 0.5) * mpm / n - lead), () => { allowed++; rel(); });
    }
  }
  if (c.staff || c.abs) {
    const shiftLen = H * 60 / c.shifts;
    const crew = () => {
      const k = Math.floor((now % (H * 60)) / shiftLen + 1e-9) % c.shifts, frac = c.staff ? (c.staff[k] ?? 1) : 1;
      S.forEach(s => {
        if (!(s.hc > 0)) { s.off = 0; return; }
        const staffed = Math.round(s.n * frac);
        let absent = 0;
        for (let i = 0; i < staffed; i++) if (Math.random() < c.abs) absent++;
        if (cnt()) s.offT += s.off * (now - Math.max(s.offSince, warm));
        s.offSince = now;
        s.off = s.n - staffed + absent;
        tryStart(s);
      });
    };
    for (let t = 0; t < hor; t += shiftLen) push(t, crew);
  }
  c.sh.forEach(h => {
    const mt = h.m * (dual ? 2 : 1);
    const go = () => push(now + ex(mt * 60), () => {
      h.b.forEach(i => S[i].blk++);
      push(now + ex(h.d * 60), () => { h.b.forEach(i => { S[i].blk--; tryStart(S[i]); }); go(); });
    });
    go();
  });
  rel();
  while (hp.length) { const e = pop(); if (e.t > hor) break; now = e.t; e.f(); }
  if (warm > 0) g[0] *= c.days / (c.days - warmDays);
  const meas = hor - warm;
  S.forEach(s => { if (s.off) s.offT += s.off * (hor - Math.max(s.offSince, warm)); });
  return { g, util: S.map(s => Math.min(1, (s.busy + s.down + s.offT) / (meas * s.n))), flow: nFlow ? flow / nFlow : 0 };
}

function runMany(c, o, progress) {
  const out = { months: Array.from({ length: o.months }, () => []), util: c.st.map(() => 0), flow: 0 };
  for (let r = 0; r < o.reps; r++) {
    const x = sim(c, o.months, o.dual, o.learn, o.warm, o.demand);
    x.g.forEach((v, m) => out.months[m].push(v));
    x.util.forEach((u, i) => { out.util[i] += u / o.reps; });
    out.flow += x.flow / o.reps;
    if (progress) progress((r + 1) / o.reps);
  }
  return out;
}

if (typeof module !== 'undefined') module.exports = { compile, sim, runMany };
