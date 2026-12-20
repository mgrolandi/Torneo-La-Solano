// Funciones comunes a todas las pantallas
// Torneo de la dirección: /e/<torneo>/...
const EID = decodeURIComponent((location.pathname.match(/^\/e\/([^/]+)/) || [])[1] || '');
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, { method = 'GET', body, admin = false } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (admin) headers['x-admin-key'] = localStorage.getItem('adminKey') || '';
  const r = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || 'Hubo un problema. Probá de nuevo.'); e.status = r.status; e.data = j; throw e; }
  return j;
}

// Actualización en vivo: escucha al servidor y, por las dudas, consulta cada 15 s.
function live(onUpdate) {
  let t = null;
  const run = () => { clearTimeout(t); t = setTimeout(onUpdate, 150); };
  try {
    const es = new EventSource('/api/stream');
    es.onmessage = run;
  } catch (e) { /* sin SSE: queda el sondeo */ }
  setInterval(onUpdate, 15000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) onUpdate(); });
  onUpdate();
}

// Timer sincronizado con el reloj del servidor
let clockSkew = 0;
function setServerNow(now) { clockSkew = now - Date.now(); }
function remaining(endsAt) { return Math.max(0, endsAt - (Date.now() + clockSkew)); }
function fmt(ms) {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function tickTimers() {
  document.querySelectorAll('[data-ends]').forEach((el) => {
    const ms = remaining(Number(el.dataset.ends));
    el.textContent = ms > 0 ? fmt(ms) : '¡Tiempo!';
    el.classList.toggle('fin', ms <= 0);
  });
}
setInterval(tickTimers, 500);

// Encabezado: arriba el nombre de la app, abajo el evento (y un agregado opcional, ej. "Panel")
let hdrExtra = '';
function header(extra = '') {
  hdrExtra = extra;
  const h = document.createElement('header');
  h.className = 'top';
  h.innerHTML = `<img src="/logo" alt="La Solano" onerror="this.style.display='none'"><div><div class="t">Torneos a la mejicana</div><div class="s" id="hdrEvento">${esc(extra)}</div></div>`;
  document.body.prepend(h);
}
function setTitle(t) {
  const el = $('#hdrEvento');
  if (el) el.textContent = t && hdrExtra ? `${t} · ${hdrExtra}` : (t || hdrExtra);
  document.title = t + ' – Torneos a la mejicana';
}

function toast(msg) {
  const d = document.createElement('div');
  d.className = 'toast'; d.textContent = msg;
  document.body.appendChild(d);
  setTimeout(() => d.remove(), 2500);
}

const avg = (x) => (Math.round(x * 100) / 100).toFixed(2).replace('.', ',');

// Aviso de ronda nueva: vibra y suena (si el navegador lo permite)
let audioCtx = null;
function unlockSound() {
  try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch (e) {}
}
function alertNewRound() {
  try { navigator.vibrate && navigator.vibrate([400, 150, 400, 150, 400]); } catch (e) {}
  if (!audioCtx) return;
  [0, 0.35, 0.7].forEach((t) => {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = 880; o.connect(g); g.connect(audioCtx.destination);
    g.gain.setValueAtTime(0.3, audioCtx.currentTime + t);
    g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + t + 0.3);
    o.start(audioCtx.currentTime + t); o.stop(audioCtx.currentTime + t + 0.3);
  });
}
