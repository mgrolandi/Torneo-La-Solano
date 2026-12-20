// Guarda el estado en PostgreSQL (Railway) o, si no hay base, en un archivo local.
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'data.json');
let pool = null;

async function init() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    const ssl = process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : undefined;
    pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl });
    await pool.query('CREATE TABLE IF NOT EXISTS app_state (id TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())');
    console.log('Base de datos: PostgreSQL');
  } else {
    console.log('Base de datos: archivo local data.json');
  }
}

async function load() {
  if (pool) {
    const r = await pool.query("SELECT data FROM app_state WHERE id = 'main'");
    return r.rows[0] ? r.rows[0].data : null;
  }
  return fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : null;
}

async function save(state) {
  const json = JSON.stringify(state);
  if (pool) {
    await pool.query(
      "INSERT INTO app_state (id, data, updated_at) VALUES ('main', $1, now()) ON CONFLICT (id) DO UPDATE SET data = $1, updated_at = now()",
      [json]
    );
  } else {
    fs.writeFileSync(FILE + '.tmp', json);
    fs.renameSync(FILE + '.tmp', FILE);
  }
}

module.exports = { init, load, save };
