// Lógica del torneo Mexicano: estadísticas, tabla, armado de rondas, calculadora y simulación.

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(arr, rnd = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const pairKey = (x, y) => (x < y ? `${x}|${y}` : `${y}|${x}`);

// Juega al pádel, no fue dado de baja
const isPlayer = (p) => p.plays !== false;
const isActive = (p) => isPlayer(p) && p.active !== false;

function computeStats(state) {
  const st = new Map();
  for (const p of state.players) {
    st.set(p.id, { id: p.id, matches: 0, games: 0, against: 0, history: [] });
  }
  const pairs = new Map();
  for (const r of state.rounds) {
    const played = new Set();
    for (const m of r.matches) {
      for (const id of [...m.a, ...m.b]) played.add(id);
      for (const team of [m.a, m.b]) {
        const k = pairKey(team[0], team[1]);
        pairs.set(k, (pairs.get(k) || 0) + 1);
      }
      if (m.status === 'ok' && m.score) {
        for (const id of m.a) {
          const s = st.get(id); if (!s) continue;
          s.matches++; s.games += m.score.a; s.against += m.score.b;
        }
        for (const id of m.b) {
          const s = st.get(id); if (!s) continue;
          s.matches++; s.games += m.score.b; s.against += m.score.a;
        }
      }
    }
    for (const id of played) st.get(id)?.history.push('J');
    for (const id of r.resting || []) st.get(id)?.history.push('D');
  }
  return { st, pairs };
}

function ranking(state) {
  const { st } = computeStats(state);
  const rows = state.players
    .filter((p) => isPlayer(p) && (p.active !== false || st.get(p.id).matches > 0))
    .map((p) => {
      const s = st.get(p.id);
      return {
        id: p.id, name: p.name, matches: s.matches, games: s.games, against: s.against,
        diff: s.games - s.against, avg: s.matches ? s.games / s.matches : 0,
        played: s.history.filter((h) => h === 'J').length,
        active: p.active !== false,
      };
    });
  rows.sort((x, y) => y.avg - x.avg || y.games - x.games || y.diff - x.diff || x.name.localeCompare(y.name, 'es'));
  rows.forEach((r, i) => (r.pos = i + 1));
  return rows;
}

function trailing(h, ch) {
  let n = 0;
  for (let i = h.length - 1; i >= 0 && h[i] === ch; i--) n++;
  return n;
}

// Arma la ronda siguiente. No modifica el estado: devuelve la ronda.
// Ordena por prioridad para jugar y separa los que juegan de los que descansan.
function choosePlayers(histories, slots, rnd, planned = new Set()) {
  const info = [...histories.entries()].map(([id, h]) => ({
    id,
    planned: planned.has(id),
    restedLast: h[h.length - 1] === 'D',
    playStreak: trailing(h, 'J'),
    restStreak: trailing(h, 'D'),
    played: h.filter((x) => x === 'J').length,
    r: rnd(),
  }));
  info.sort((a, b) => {
    if (a.planned !== b.planned) return a.planned ? -1 : 1;
    if (a.restedLast !== b.restedLast) return a.restedLast ? -1 : 1;
    const a2 = a.playStreak >= 2, b2 = b.playStreak >= 2;
    if (a2 !== b2) return a2 ? 1 : -1;
    return a.played - b.played || b.restStreak - a.restStreak || a.r - b.r;
  });
  return { selected: info.slice(0, slots).map((x) => x.id), resting: info.slice(slots).map((x) => x.id) };
}

// Fixture: quién juega y quién descansa en cada ronda, desde la ronda siguiente a la actual.
// (Las parejas y rivales se arman en cada ronda según la tabla: así funciona el Mexicano.)
function buildFixture(state, playerIds, courts, count, rnd = Math.random) {
  const { st } = computeStats(state);
  const histories = new Map(playerIds.map((id) => [id, (st.get(id)?.history || []).slice()]));
  const c = Math.min(courts, Math.floor(playerIds.length / 4));
  if (c < 1) throw new Error('Hacen falta al menos 4 jugadores para armar el fixture.');
  const rounds = [];
  for (let i = 0; i < count; i++) {
    const { selected, resting } = choosePlayers(histories, c * 4, rnd);
    const sel = new Set(selected);
    for (const [id, h] of histories) h.push(sel.has(id) ? 'J' : 'D');
    rounds.push({ plays: selected, rests: resting });
  }
  return { startRound: state.rounds.length + 1, courts: c, rounds, players: playerIds, createdAt: Date.now() };
}

function buildRound(state, rnd = Math.random, now = Date.now()) {
  const pool = state.players.filter((p) => isActive(p) && p.present);
  const courts = Math.min(Number(state.event.courts) || 1, Math.floor(pool.length / 4));
  if (courts < 1) throw new Error('Hacen falta al menos 4 jugadores presentes para armar una ronda.');
  const { st, pairs } = computeStats(state);

  // 1) Quiénes juegan. Si hay fixture, primero los que el fixture pone a jugar en esta ronda;
  //    después: los que descansaron la ronda anterior, evitar 3 seguidas, los que jugaron menos.
  const fx = state.event.fixture;
  const fxRound = fx ? fx.rounds[state.rounds.length + 1 - fx.startRound] : null;
  const planned = new Set(fxRound ? fxRound.plays : []);
  const histories = new Map(pool.map((p) => [p.id, st.get(p.id).history]));
  const slots = courts * 4;
  const { selected, resting } = choosePlayers(histories, slots, rnd, planned);

  // 2) Orden: ronda 1 al azar; después por tabla.
  const anyResults = state.rounds.some((r) => r.matches.some((m) => m.status === 'ok'));
  let order;
  if (!anyResults) {
    order = shuffle(selected, rnd);
  } else {
    const pos = new Map(ranking(state).map((r) => [r.id, r.pos]));
    order = selected.slice().sort((a, b) => (pos.get(a) ?? 999) - (pos.get(b) ?? 999));
  }

  // 3) Canchas de a 4 seguidos de la tabla: 1.º+4.º vs 2.º+3.º (si no repite compañero).
  const matches = [];
  for (let c = 0; c < courts; c++) {
    const [p1, p2, p3, p4] = order.slice(c * 4, c * 4 + 4);
    const options = [
      [[p1, p4], [p2, p3]],
      [[p1, p3], [p2, p4]],
      [[p1, p2], [p3, p4]],
    ];
    let best = options[0], bestRep = Infinity;
    for (const o of options) {
      const rep = (pairs.get(pairKey(...o[0])) || 0) + (pairs.get(pairKey(...o[1])) || 0);
      if (rep < bestRep) { best = o; bestRep = rep; }
    }
    matches.push({ court: c + 1, a: best[0], b: best[1], score: null, status: null, reportedTeam: null });
  }

  const minutes = Number(state.event.roundMinutes) || 20;
  return {
    n: state.rounds.length + 1,
    startedAt: now,
    endsAt: now + minutes * 60000,
    matches,
    resting,
  };
}

function roundComplete(round) {
  return !!round && round.matches.every((m) => m.status === 'ok');
}

// Calculadora: según jugadores y horas, cuántas canchas conviene.
function calculator({ players, hours, minutes = 20, courtsAvailable = 0, target = 0 }) {
  players = Math.max(0, Math.floor(players));
  minutes = Math.max(5, Number(minutes) || 20);
  hours = Math.max(0, Number(hours) || 0);
  const rounds = Math.floor((hours * 60) / minutes);
  const maxCourts = Math.floor(players / 4);
  const limit = courtsAvailable > 0 ? Math.min(courtsAvailable, maxCourts) : maxCourts;
  const rows = [];
  for (let c = 1; c <= limit; c++) {
    const playing = c * 4;
    const resting = players - playing;
    const perPlayer = players ? (rounds * playing) / players : 0;
    const noDoubleRest = playing * 2 >= players; // nadie descansa 2 seguidas
    const noTriplePlay = resting === 0 || resting * 3 >= players; // nadie juega 3 seguidas
    const roundsForTarget = target > 0 ? Math.ceil((target * players) / playing) : null;
    rows.push({
      courts: c, playing, resting, rounds,
      perPlayer: Math.round(perPlayer * 10) / 10,
      minPerPlayer: players ? Math.floor((rounds * playing) / players) : 0,
      noDoubleRest, noTriplePlay,
      hoursForTarget: roundsForTarget ? Math.round(((roundsForTarget * minutes) / 60) * 10) / 10 : null,
    });
  }
  // Recomendado: las MÍNIMAS canchas necesarias para que nadie descanse dos rondas seguidas
  // (y, si se pidió, para llegar a los partidos por persona).
  const ok = rows.filter((r) => r.noDoubleRest && (!(target > 0) || r.perPlayer >= target));
  const okRest = rows.filter((r) => r.noDoubleRest);
  const recommended = ok[0] || okRest[okRest.length - 1] || rows[rows.length - 1] || null;
  const enough = !!(rows.length && rows[rows.length - 1].noDoubleRest);
  return {
    players, hours, minutes, rounds, maxCourts,
    minCourtsNoDoubleRest: Math.ceil(players / 8),
    rows, recommended: recommended ? recommended.courts : null, enough,
  };
}

const FAKE = ['Gastón', 'Pocha', 'Hugo', 'Ana', 'Beto', 'Caro', 'Dani', 'Eli', 'Facu', 'Gabi', 'Juli', 'Lucho', 'Mati', 'Nati',
  'Oscar', 'Pato', 'Quique', 'Romi', 'Santi', 'Tati', 'Uli', 'Vale', 'Walter', 'Xime', 'Yami', 'Zoe', 'Coco', 'Lola', 'Tito',
  'Mora', 'Nico', 'Pili', 'Rocío', 'Sofi', 'Tomi', 'Vicky', 'Joaco', 'Kari', 'Lean', 'Meli'];
const fakeName = (i) => `${FAKE[i % FAKE.length]}${i >= FAKE.length ? ' ' + (Math.floor(i / FAKE.length) + 1) : ''} (prueba)`;

function randomScore(rnd, games, skillA, skillB) {
  const pA = 1 / (1 + Math.exp(-(skillA - skillB)));
  const aWins = rnd() < pA;
  const loser = Math.floor(rnd() * games);
  return aWins ? { a: games, b: loser } : { a: loser, b: games };
}

// Simula un torneo entero en memoria (no toca los datos reales).
function simulate({ players = 30, courts = 4, rounds = 9, games = 3, seed } = {}) {
  const rnd = mulberry32(seed || Date.now());
  const state = {
    event: { courts, gamesPerMatch: games, roundMinutes: 20 },
    players: Array.from({ length: players }, (_, i) => ({
      id: 's' + i, name: fakeName(i), plays: true, active: true, present: true, skill: rnd() * 3,
    })),
    rounds: [],
  };
  const skill = new Map(state.players.map((p) => [p.id, p.skill]));
  for (let r = 0; r < rounds; r++) {
    const round = buildRound(state, rnd, r * 1200000);
    for (const m of round.matches) {
      const sa = (skill.get(m.a[0]) + skill.get(m.a[1])) / 2;
      const sb = (skill.get(m.b[0]) + skill.get(m.b[1])) / 2;
      m.score = randomScore(rnd, games, sa, sb);
      m.status = 'ok';
    }
    state.rounds.push(round);
  }
  const { st, pairs } = computeStats(state);
  const perPlayer = state.players.map((p) => {
    const h = st.get(p.id).history;
    let maxRest = 0, maxPlay = 0, cr = 0, cp = 0;
    for (const x of h) {
      if (x === 'D') { cr++; cp = 0; } else { cp++; cr = 0; }
      maxRest = Math.max(maxRest, cr); maxPlay = Math.max(maxPlay, cp);
    }
    return { name: p.name, played: h.filter((x) => x === 'J').length, history: h.join(''), maxRest, maxPlay };
  });
  const played = perPlayer.map((p) => p.played);
  let partnerRepeats = 0;
  for (const v of pairs.values()) if (v > 1) partnerRepeats += v - 1;
  return {
    players, courts, rounds, games,
    minPlayed: Math.min(...played), maxPlayed: Math.max(...played),
    avgPlayed: Math.round((played.reduce((a, b) => a + b, 0) / players) * 10) / 10,
    doubleRests: perPlayer.filter((p) => p.maxRest >= 2).length,
    triplePlays: perPlayer.filter((p) => p.maxPlay >= 3).length,
    partnerRepeats,
    perPlayer,
    ranking: ranking(state).map((r) => ({ pos: r.pos, name: r.name, matches: r.matches, games: r.games, avg: Math.round(r.avg * 100) / 100 })),
  };
}

module.exports = { buildFixture, buildRound, ranking, computeStats, roundComplete, calculator, simulate, shuffle, fakeName, isActive, isPlayer };
