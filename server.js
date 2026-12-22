const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const QRCode = require('qrcode');
const store = require('./lib/store');
const M = require('./lib/mexicano');

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'solano';
const PORT = process.env.PORT || 3000;

const app = express();
app.use(express.json({ limit: '200kb' }));

// ---------- Estado ----------
function defaultEvent() {
  return {
    name: 'Cumple de Pancho', courts: 4, courtsAvailable: 4, maxPlayers: 30, gamesPerMatch: 3, roundMinutes: 20, hours: 3,
    closeDate: '', registrationClosed: false, autoNext: false, status: 'inscripcion', closedAt: null, courtsManual: false,
  };
}
// Se guardan varios torneos. `state` apunta al torneo con el que se está trabajando en cada pedido.
let db = { version: 1, events: [] };
let state = null;

function slugify(t) {
  return String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'torneo';
}
function createEvent(name) {
  let id = slugify(name), n = 2;
  while (db.events.some((e) => e.id === id)) id = `${slugify(name)}-${n++}`;
  const ev = defaultEvent();
  ev.name = name;
  const obj = { id, createdAt: Date.now(), event: ev, players: [], rounds: [] };
  db.events.push(obj);
  return obj;
}
// Torneo por defecto para /inscripcion y /tv sin torneo: el más nuevo que no esté cerrado
function defaultEventObj() {
  const open = db.events.filter((e) => e.event.status !== 'cerrado');
  return (open.length ? open : db.events).slice().sort((a, b) => b.createdAt - a.createdAt)[0] || null;
}
function withEvent(req, res, next) {
  state = db.events.find((e) => e.id === req.params.eid) || null;
  if (!state) return res.status(404).json({ error: 'No existe ese torneo.' });
  next();
}

let saveChain = Promise.resolve();
const clients = new Set();

function commit() {
  try { if (state) autoCourts(); } catch (e) { /* sin datos suficientes */ }
  db.version++;
  const snapshot = JSON.parse(JSON.stringify(db));
  saveChain = saveChain.then(() => store.save(snapshot)).catch((e) => console.error('Error guardando:', e));
  for (const res of clients) res.write(`data: ${db.version}\n\n`);
  return saveChain;
}

const newId = () => crypto.randomBytes(6).toString('hex');
const newToken = () => crypto.randomBytes(9).toString('base64url');
const byId = (id) => state.players.find((p) => p.id === id);
const nameOf = (id) => byId(id)?.name || '¿?';
const currentRound = () => state.rounds[state.rounds.length - 1] || null;

// La inscripción la abre y la cierra la organizadora a mano.
// "Inscripción hasta" es solo un texto informativo que ve la gente.
// Quien se anota con el torneo en juego entra en la ronda siguiente cuando marca "Estoy acá".
function registrationOpen() {
  return state.event.status !== 'cerrado' && !state.event.registrationClosed;
}

function publicEvent() {
  const e = state.event;
  return {
    name: e.name, courts: e.courts, gamesPerMatch: e.gamesPerMatch, roundMinutes: e.roundMinutes,
    status: e.status, closeDate: e.closeDate, date: e.date || '', registrationOpen: registrationOpen(),
    estimatedRounds: Math.floor(((Number(e.hours) || 0) * 60) / (Number(e.roundMinutes) || 20)),
  };
}

function cleanText(s, max = 60) {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function playerFromBody(b) {
  return {
    name: cleanText(b.name),
    phone: cleanText(b.phone, 30),
    plays: b.plays !== false && b.plays !== 'no',
    level: ['principiante', 'intermedio', 'avanzado'].includes(b.level) ? b.level : '',
  };
}

function maybeAutoNext() {
  const r = currentRound();
  if (state.event.autoNext && state.event.status === 'jugando' && M.roundComplete(r)) {
    try { startRound(); commit(); } catch (e) { console.log('Auto ronda:', e.message); }
  }
}

function startRound() {
  const round = M.buildRound(state);
  state.rounds.push(round);
  state.event.status = 'jugando';
  return round;
}

function matchView(m) {
  return {
    court: m.court,
    a: m.a.map(nameOf), b: m.b.map(nameOf),
    score: m.score, status: m.status, reportedTeam: m.reportedTeam,
  };
}

function podium() {
  return M.ranking(state).slice(0, 3).map((r) => ({ pos: r.pos, name: r.name, games: r.games, matches: r.matches, avg: r.avg }));
}

function roundText() {
  const r = currentRound();
  if (!r) return '';
  const lines = [`🎾 ${state.event.name} – Ronda ${r.n}`];
  for (const m of r.matches) lines.push(`Cancha ${m.court}: ${m.a.map(nameOf).join(' y ')} vs. ${m.b.map(nameOf).join(' y ')}`);
  if (r.resting.length) lines.push(`Descansan: ${r.resting.map(nameOf).join(', ')}`);
  return lines.join('\n');
}

// Aviso de la organizadora: se muestra en los links personales y en la TV durante 15 minutos
function activeNotice() {
  const n = state.notice;
  return n && Date.now() - n.at < 15 * 60000 ? n : null;
}

// ---------- Tiempo real (Server-Sent Events) ----------
app.get('/api/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write(`data: ${db.version}\n\n`);
  clients.add(res);
  req.on('close', () => clients.delete(res));
});
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 25000);

// ---------- Público ----------
app.get('/api/e/:eid/public', withEvent, (req, res) => {
  res.json({ event: publicEvent(), registered: state.players.filter(M.isPlayer).length, maxPlayers: state.event.maxPlayers });
});

app.post('/api/e/:eid/register', withEvent, (req, res) => {
  if (!registrationOpen()) return res.status(400).json({ error: 'La inscripción está cerrada. Hablá con la organizadora.' });
  const data = playerFromBody(req.body || {});
  if (data.name.length < 3) return res.status(400).json({ error: 'Poné tu nombre y apellido.' });
  if (data.phone.replace(/\D/g, '').length < 6) return res.status(400).json({ error: 'Poné tu celular.' });
  const dup = state.players.find((p) => p.phone && p.phone.replace(/\D/g, '') === data.phone.replace(/\D/g, ''));
  if (dup) return res.json({ token: dup.token, existing: true });
  if (data.plays && state.players.filter(M.isPlayer).length >= state.event.maxPlayers) {
    return res.status(400).json({ error: 'Se completó el cupo de jugadores. Hablá con la organizadora.' });
  }
  const p = { id: newId(), token: newToken(), ...data, present: false, active: true, createdAt: Date.now() };
  state.players.push(p);
  commit();
  res.json({ token: p.token });
});

function playerByToken(req, res) {
  let p = null;
  for (const ev of db.events) {
    p = ev.players.find((x) => x.token === req.params.token);
    if (p) { state = ev; break; }
  }
  if (!p) { res.status(404).json({ error: 'No encontramos tu inscripción. Revisá el link.' }); return null; }
  return p;
}

function myMatch(p) {
  const r = currentRound();
  if (!r) return { r: null, m: null };
  const m = r.matches.find((x) => x.a.includes(p.id) || x.b.includes(p.id));
  return { r, m };
}

app.get('/api/me/:token', (req, res) => {
  const p = playerByToken(req, res); if (!p) return;
  const rk = M.ranking(state);
  const mine = rk.find((x) => x.id === p.id) || null;
  const { r, m } = myMatch(p);
  let current = null;
  if (r) {
    if (m) {
      const team = m.a.includes(p.id) ? 'a' : 'b';
      const mineIds = m[team], other = m[team === 'a' ? 'b' : 'a'];
      current = {
        type: 'juega', round: r.n, court: m.court, myTeam: team,
        partner: nameOf(mineIds.find((id) => id !== p.id)),
        rivals: other.map(nameOf),
        score: m.score, status: m.status, reportedTeam: m.reportedTeam,
      };
    } else if (r.resting.includes(p.id)) {
      const slots = r.matches.length * 4;
      current = { type: 'descansa', round: r.n, nextRound: r.n + 1, sure: r.resting.length <= slots };
    } else {
      current = { type: 'fuera', round: r.n };
    }
  }
  res.json({
    now: Date.now(),
    eventId: state.id,
    event: publicEvent(),
    me: { name: p.name, present: !!p.present, active: p.active !== false, plays: p.plays !== false },
    round: r ? { n: r.n, startedAt: r.startedAt, endsAt: r.endsAt, complete: M.roundComplete(r) } : null,
    current,
    myRounds: state.event.fixture ? state.event.fixture.rounds.map((r, i) => ({ n: state.event.fixture.startRound + i, plays: r.plays.includes(p.id) })).filter((r) => state.event.fixture.players.includes(p.id)) : null,
    stats: mine ? { pos: mine.pos, of: rk.length, matches: mine.matches, games: mine.games, avg: mine.avg } : null,
    ranking: rk.map((x) => ({ pos: x.pos, name: x.name, matches: x.matches, games: x.games, avg: x.avg, me: x.id === p.id })),
    podium: state.event.status === 'cerrado' ? podium() : null,
    notice: activeNotice(),
  });
});

app.post('/api/me/:token/present', (req, res) => {
  const p = playerByToken(req, res); if (!p) return;
  if (state.event.status === 'cerrado') return res.status(400).json({ error: 'El torneo ya terminó.' });
  p.present = true;
  commit();
  res.json({ ok: true });
});

function validScore(a, b) {
  const g = Number(state.event.gamesPerMatch) || 3;
  a = Number(a); b = Number(b);
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0 || a > g || b > g) return null;
  if (a === g && b === g) return null;
  return { a, b };
}

app.post('/api/me/:token/report', (req, res) => {
  const p = playerByToken(req, res); if (!p) return;
  const { m } = myMatch(p);
  if (!m) return res.status(400).json({ error: 'No tenés partido en esta ronda.' });
  if (m.status === 'ok') return res.status(400).json({ error: 'Este resultado ya está confirmado. Si hay un error, avisale a la organizadora.' });
  const team = m.a.includes(p.id) ? 'a' : 'b';
  // El jugador carga "nosotros" y "ellos"; se guarda como equipo a / equipo b.
  const us = req.body.us, them = req.body.them;
  const s = team === 'a' ? validScore(us, them) : validScore(them, us);
  if (!s) return res.status(400).json({ error: 'Resultado inválido.' });
  m.score = s; m.status = 'pendiente'; m.reportedTeam = team; m.reportedBy = p.id; m.reportedAt = Date.now();
  commit();
  res.json({ ok: true });
});

app.post('/api/me/:token/confirm', (req, res) => {
  const p = playerByToken(req, res); if (!p) return;
  const { m } = myMatch(p);
  if (!m || m.status !== 'pendiente') return res.status(400).json({ error: 'No hay resultado para confirmar.' });
  const team = m.a.includes(p.id) ? 'a' : 'b';
  if (team === m.reportedTeam) return res.status(400).json({ error: 'Lo tiene que confirmar alguien de la otra pareja.' });
  m.status = req.body.ok ? 'ok' : 'conflicto';
  m.confirmedBy = p.id;
  commit();
  maybeAutoNext();
  res.json({ ok: true });
});

// ---------- TV ----------
app.get('/api/e/:eid/tv', withEvent, (req, res) => {
  const r = currentRound();
  res.json({
    now: Date.now(),
    event: publicEvent(),
    present: state.players.filter((p) => M.isActive(p) && p.present).length,
    registered: state.players.filter(M.isPlayer).length,
    round: r ? { n: r.n, startedAt: r.startedAt, endsAt: r.endsAt, matches: r.matches.map(matchView), resting: r.resting.map(nameOf), complete: M.roundComplete(r) } : null,
    ranking: M.ranking(state).map((x) => ({ pos: x.pos, name: x.name, matches: x.matches, games: x.games, avg: x.avg })),
    podium: state.event.status === 'cerrado' ? podium() : null,
    notice: activeNotice(),
  });
});

// ---------- QR ----------
app.get('/api/qr.svg', async (req, res) => {
  const text = String(req.query.text || '').slice(0, 300);
  if (!text) return res.status(400).end();
  const svg = await QRCode.toString(text, { type: 'svg', margin: 1, color: { dark: '#01203f', light: '#ffffff' } });
  res.type('image/svg+xml').send(svg);
});

// ---------- Administración ----------
function admin(req, res, next) {
  const key = req.get('x-admin-key') || req.query.key;
  if (key !== ADMIN_PASSWORD) return res.status(401).json({ error: 'Clave incorrecta.' });
  next();
}
app.use('/api/admin', admin);

app.post('/api/admin/login', (req, res) => res.json({ ok: true }));

// Lista de torneos
app.get('/api/admin/events', (req, res) => {
  res.json(db.events.slice().sort((a, b) => b.createdAt - a.createdAt).map((e) => ({
    id: e.id, name: e.event.name, date: e.event.date || '', status: e.event.status, createdAt: e.createdAt,
    players: e.players.filter(M.isPlayer).length, rounds: e.rounds.length,
  })));
});

app.delete('/api/admin/events/:eid', (req, res) => {
  const i = db.events.findIndex((e) => e.id === req.params.eid);
  if (i < 0) return res.status(404).json({ error: 'No existe ese torneo.' });
  db.events.splice(i, 1);
  state = null;
  commit();
  res.json({ ok: true });
});

app.get('/api/admin/e/:eid/state', withEvent, (req, res) => {
  const r = currentRound();
  res.json({
    now: Date.now(),
    event: state.event,
    registrationOpen: registrationOpen(),
    players: state.players,
    rounds: state.rounds.map((x) => ({ ...x, matches: x.matches.map((m) => ({ ...m, aNames: m.a.map(nameOf), bNames: m.b.map(nameOf) })), restingNames: x.resting.map(nameOf) })),
    roundComplete: M.roundComplete(r),
    ranking: M.ranking(state),
    roundText: roundText(),
    plan: plan(),
    fixture: fixtureView(),
    notice: activeNotice(),
    id: state.id,
  });
});

// Cálculo automático según la gente anotada (o presente, el día del evento)
function plan() {
  const e = state.event;
  const juegan = state.players.filter(M.isActive);
  const presentes = juegan.filter((p) => p.present).length;
  const basedOn = presentes >= 4 ? 'presentes' : 'inscriptos';
  const players = basedOn === 'presentes' ? presentes : juegan.length;
  const calc = M.calculator({ players, hours: e.hours, minutes: e.roundMinutes, courtsAvailable: e.courtsAvailable || e.courts });
  const rec = calc.rows.find((r) => r.courts === calc.recommended) || null;
  const max = calc.rows[calc.rows.length - 1] || null;
  return {
    basedOn, players, rounds: calc.rounds, recommended: calc.recommended, perPlayer: rec ? rec.perPlayer : 0, resting: rec ? rec.resting : 0,
    available: e.courtsAvailable || e.courts, enough: calc.enough,
    maxUsable: max ? max.courts : 0, maxPerPlayer: max ? max.perPlayer : 0,
    options: calc.rows.map((r) => ({ courts: r.courts, perPlayer: r.perPlayer, resting: r.resting, noDoubleRest: r.noDoubleRest })),
  };
}

// Si no se eligieron las canchas a mano, se ajustan solas a lo recomendado
function autoCourts() {
  const e = state.event;
  if (e.courtsManual || e.status === 'cerrado') return;
  const p = plan();
  if (p.recommended && p.recommended !== e.courts) e.courts = p.recommended;
}

const num = (v, min, max, def) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

app.post('/api/admin/e/:eid/config', withEvent, (req, res) => {
  const b = req.body || {}, e = state.event;
  if (b.name !== undefined) e.name = cleanText(b.name, 80) || e.name;
  if (b.courtsAvailable !== undefined) e.courtsAvailable = num(b.courtsAvailable, 1, 30, e.courtsAvailable);
  if (b.courts !== undefined) { e.courts = num(b.courts, 1, 30, e.courts); e.courtsManual = true; }
  if (b.courtsAuto) e.courtsManual = false;
  if (b.maxPlayers !== undefined) e.maxPlayers = num(b.maxPlayers, 4, 500, e.maxPlayers);
  if (b.gamesPerMatch !== undefined) e.gamesPerMatch = num(b.gamesPerMatch, 1, 9, e.gamesPerMatch);
  if (b.roundMinutes !== undefined) e.roundMinutes = num(b.roundMinutes, 5, 120, e.roundMinutes);
  if (b.hours !== undefined) e.hours = num(b.hours, 0.5, 24, e.hours);
  if (b.closeDate !== undefined) e.closeDate = cleanText(b.closeDate, 60);
  if (b.registrationClosed !== undefined) e.registrationClosed = !!b.registrationClosed;
  if (b.date !== undefined) e.date = cleanText(b.date, 30);
  if (b.autoNext !== undefined) e.autoNext = !!b.autoNext;
  commit();
  maybeAutoNext();
  res.json({ ok: true });
});

app.post('/api/admin/e/:eid/players', withEvent, (req, res) => {
  const data = playerFromBody(req.body || {});
  if (data.name.length < 2) return res.status(400).json({ error: 'Falta el nombre.' });
  const p = { id: newId(), token: newToken(), ...data, present: !!req.body.present, active: true, createdAt: Date.now() };
  state.players.push(p);
  commit();
  res.json({ ok: true, id: p.id });
});

app.put('/api/admin/e/:eid/players/:id', withEvent, (req, res) => {
  const p = byId(req.params.id);
  if (!p) return res.status(404).json({ error: 'No existe.' });
  const b = req.body || {};
  if (b.name !== undefined) p.name = cleanText(b.name) || p.name;
  if (b.phone !== undefined) p.phone = cleanText(b.phone, 30);
  if (b.plays !== undefined) p.plays = !!b.plays;
  if (b.level !== undefined) p.level = ['principiante', 'intermedio', 'avanzado'].includes(b.level) ? b.level : '';
  if (b.present !== undefined) p.present = !!b.present;
  if (b.active !== undefined) p.active = !!b.active;
  commit();
  res.json({ ok: true });
});

app.delete('/api/admin/e/:eid/players/:id', withEvent, (req, res) => {
  const id = req.params.id;
  const used = state.rounds.some((r) => r.resting.includes(id) || r.matches.some((m) => m.a.includes(id) || m.b.includes(id)));
  if (used) return res.status(400).json({ error: 'Ya figura en rondas jugadas. Usá "Sacar del torneo" en lugar de borrar.' });
  state.players = state.players.filter((p) => p.id !== id);
  commit();
  res.json({ ok: true });
});

app.post('/api/admin/e/:eid/round', withEvent, (req, res) => {
  if (state.event.status === 'cerrado') return res.status(400).json({ error: 'El torneo está cerrado.' });
  const r = currentRound();
  if (r && !M.roundComplete(r) && !req.body.force) {
    return res.status(409).json({ error: 'Faltan resultados de la ronda actual.', needForce: true });
  }
  try {
    const round = startRound();
    commit();
    res.json({ ok: true, n: round.n });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/admin/e/:eid/round/undo', withEvent, (req, res) => {
  const r = currentRound();
  if (!r) return res.status(400).json({ error: 'No hay rondas.' });
  if (r.matches.some((m) => m.status === 'ok') && !req.body.force) {
    return res.status(409).json({ error: 'La ronda ya tiene resultados confirmados.', needForce: true });
  }
  state.rounds.pop();
  if (!state.rounds.length) state.event.status = 'inscripcion';
  commit();
  res.json({ ok: true });
});

app.post('/api/admin/e/:eid/result', withEvent, (req, res) => {
  const { round, court, a, b, clear } = req.body || {};
  const r = state.rounds.find((x) => x.n === Number(round));
  const m = r && r.matches.find((x) => x.court === Number(court));
  if (!m) return res.status(404).json({ error: 'Partido no encontrado.' });
  if (clear) {
    m.score = null; m.status = null; m.reportedTeam = null;
  } else {
    const s = validScore(a, b);
    if (!s) return res.status(400).json({ error: 'Resultado inválido.' });
    m.score = s; m.status = 'ok'; m.reportedTeam = 'admin';
  }
  commit();
  maybeAutoNext();
  res.json({ ok: true });
});

// Fixture: quién juega y descansa en cada ronda (desde la próxima ronda)
function fixtureView() {
  const fx = state.event.fixture;
  if (!fx) return null;
  const ids = new Set(fx.players);
  const inPlan = state.players.filter((p) => M.isActive(p) && !ids.has(p.id)).map((p) => p.name);
  return { ...fx, names: Object.fromEntries(fx.players.map((id) => [id, nameOf(id)])), missing: inPlan };
}

app.post('/api/admin/e/:eid/fixture', withEvent, (req, res) => {
  const e = state.event;
  const courts = num(req.body.courts, 1, e.courtsAvailable || 30, e.courts);
  const count = num(req.body.rounds, 1, 40, Math.floor((e.hours * 60) / e.roundMinutes) || 9);
  const juegan = state.players.filter(M.isActive);
  const presentes = juegan.filter((p) => p.present);
  const base = req.body.base === 'presentes' ? presentes : juegan;
  try {
    e.fixture = M.buildFixture(state, base.map((p) => p.id), courts, count);
    e.fixture.base = req.body.base === 'presentes' ? 'presentes' : 'inscriptos';
    e.courts = e.fixture.courts;
    e.courtsManual = true;
    commit();
    res.json({ ok: true });
  } catch (x) {
    res.status(400).json({ error: x.message });
  }
});

app.delete('/api/admin/e/:eid/fixture', withEvent, (req, res) => {
  state.event.fixture = null;
  commit();
  res.json({ ok: true });
});

app.post('/api/admin/e/:eid/notice', withEvent, (req, res) => {
  const text = cleanText(req.body.text, 200);
  state.notice = text ? { text, at: Date.now() } : null;
  commit();
  res.json({ ok: true });
});

app.post('/api/admin/e/:eid/timer', withEvent, (req, res) => {
  const r = currentRound();
  if (!r) return res.status(400).json({ error: 'No hay ronda.' });
  const add = Number(req.body.addMinutes || 0);
  if (req.body.restart) {
    r.startedAt = Date.now();
    r.endsAt = r.startedAt + (Number(state.event.roundMinutes) || 20) * 60000;
  } else if (add) {
    r.endsAt = Math.max(Date.now(), r.endsAt) + add * 60000;
  }
  commit();
  res.json({ ok: true });
});

app.post('/api/admin/e/:eid/close', withEvent, (req, res) => {
  state.event.status = 'cerrado';
  state.event.closedAt = Date.now();
  commit();
  res.json({ ok: true });
});

app.post('/api/admin/e/:eid/reopen', withEvent, (req, res) => {
  state.event.status = state.rounds.length ? 'jugando' : 'inscripcion';
  commit();
  res.json({ ok: true });
});

app.post('/api/admin/events', (req, res) => {
  const b = req.body || {};
  const name = cleanText(b.name, 80);
  if (name.length < 3) return res.status(400).json({ error: 'Poné el nombre del torneo.' });
  state = createEvent(name);
  const ev = state.event;
  ev.hours = num(b.hours, 0.5, 24, 3);
  ev.roundMinutes = num(b.roundMinutes, 5, 120, 20);
  ev.gamesPerMatch = num(b.gamesPerMatch, 1, 9, 3);
  ev.maxPlayers = num(b.maxPlayers, 4, 500, 30);
  ev.courtsAvailable = num(b.courtsAvailable, 1, 30, 4);
  ev.courts = ev.courtsAvailable;
  ev.closeDate = cleanText(b.closeDate, 60);
  ev.date = cleanText(b.date, 30);
  commit();
  res.json({ ok: true, id: state.id });
});

app.post('/api/admin/e/:eid/reset', withEvent, (req, res) => {
  const mode = req.body.mode;
  if (mode === 'rondas') {
    state.rounds = [];
    state.event.fixture = null;
    state.event.status = 'inscripcion';
    for (const p of state.players) p.present = false;
  } else if (mode === 'todo') {
    state.rounds = [];
    state.players = [];
    state.event.status = 'inscripcion';
  } else {
    return res.status(400).json({ error: 'Modo inválido.' });
  }
  commit();
  res.json({ ok: true });
});

app.post('/api/admin/e/:eid/test-players', withEvent, (req, res) => {
  const n = num(req.body.n, 1, 60, 12);
  const start = state.players.filter((p) => p.test).length;
  for (let i = 0; i < n; i++) {
    state.players.push({ id: newId(), token: newToken(), name: M.fakeName(start + i), phone: '', plays: true, level: '', present: true, active: true, test: true, createdAt: Date.now() });
  }
  commit();
  res.json({ ok: true });
});

app.post('/api/admin/e/:eid/test-players/delete', withEvent, (req, res) => {
  const ids = new Set(state.players.filter((p) => p.test).map((p) => p.id));
  const used = state.rounds.some((r) => r.resting.some((id) => ids.has(id)) || r.matches.some((m) => [...m.a, ...m.b].some((id) => ids.has(id))));
  if (used) return res.status(400).json({ error: 'Hay rondas con jugadores de prueba. Primero tocá "Borrar rondas".' });
  state.players = state.players.filter((p) => !p.test);
  commit();
  res.json({ ok: true });
});

app.post('/api/admin/simulate', (req, res) => {
  const b = req.body || {};
  try {
    res.json(M.simulate({
      players: num(b.players, 4, 200, 30), courts: num(b.courts, 1, 30, 4),
      rounds: num(b.rounds, 1, 40, 9), games: num(b.games, 1, 9, 3),
    }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/admin/calc', (req, res) => {
  const b = req.body || {};
  res.json(M.calculator({
    players: num(b.players, 0, 500, 0), hours: num(b.hours, 0, 24, 3), minutes: num(b.minutes, 5, 120, 20),
    courtsAvailable: num(b.courtsAvailable, 0, 50, 0), target: num(b.target, 0, 50, 0),
  }));
});

app.get('/api/admin/e/:eid/export.csv', withEvent, (req, res) => {
  const rows = [['Posición', 'Nombre', 'Partidos', 'Games ganados', 'Games en contra', 'Diferencia', 'Promedio por partido']];
  for (const r of M.ranking(state)) rows.push([r.pos, r.name, r.matches, r.games, r.against, r.diff, r.avg.toFixed(2).replace('.', ',')]);
  const csv = '\ufeff' + rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';')).join('\r\n');
  const fname = `tabla-${state.event.name.replace(/[^\w]+/g, '-').toLowerCase()}.csv`;
  res.set('Content-Disposition', `attachment; filename="${fname}"`).type('text/csv; charset=utf-8').send(csv);
});

// ---------- Páginas ----------
const pub = path.join(__dirname, 'public');
app.get('/logo', (req, res) => {
  for (const f of ['logo.png', 'logo.jpg', 'logo.jpeg', 'logo.webp', 'logo.svg']) {
    const p = path.join(pub, f);
    if (fs.existsSync(p)) return res.sendFile(p);
  }
  res.status(404).end();
});
// Sin torneo en la dirección: va al torneo abierto más nuevo
const toDefault = (page) => (req, res) => {
  const e = defaultEventObj();
  if (!e) return res.status(404).send('Todavía no hay torneos creados.');
  res.redirect(`/e/${e.id}/${page}`);
};
app.get('/', toDefault('inscripcion'));
app.get('/inscripcion', toDefault('inscripcion'));
app.get('/tv', toDefault('tv'));
app.get('/e/:eid/inscripcion', (req, res) => res.sendFile(path.join(pub, 'inscripcion.html')));
app.get('/e/:eid/tv', (req, res) => res.sendFile(path.join(pub, 'tv.html')));
app.get('/j/:token', (req, res) => res.sendFile(path.join(pub, 'jugador.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(pub, 'admin.html')));
app.use(express.static(pub, { index: false }));

(async () => {
  await store.init();
  const saved = await store.load();
  if (saved && Array.isArray(saved.events)) {
    db = saved;
    for (const e of db.events) {
      e.event = { ...defaultEvent(), ...e.event };
      if (/^\d{4}-\d\d-\d\dT/.test(e.event.closeDate)) e.event.closeDate = '';
    }
  } else if (saved && saved.event) {
    // Datos de la versión anterior (un solo torneo): pasan a ser el primer torneo de la lista
    const ev = { ...defaultEvent(), ...saved.event };
    db = { version: saved.version || 1, events: [{ id: slugify(ev.name), createdAt: Date.now(), event: ev, players: saved.players || [], rounds: saved.rounds || [] }] };
    await store.save(db);
  } else {
    createEvent('Cumple de Pancho');
    await store.save(db);
  }
  app.listen(PORT, () => console.log(`Torneo listo en http://localhost:${PORT}`));
})().catch((e) => { console.error(e); process.exit(1); });
