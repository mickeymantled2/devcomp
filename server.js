'use strict';
const { Pool } = require('pg');
const { Db } = require('./src/db');
const { Rpc } = require('./src/rpc');
const { Engine } = require('./src/engine');
const { parseQuoteMints } = require('./src/reader');
const { createApp } = require('./src/app');

async function main() {
  const env = process.env;
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  if (!env.ADMIN_TOKEN) console.warn('ADMIN_TOKEN is not set: the admin page is disabled.');
  if (!env.RPC_URL) console.warn('RPC_URL is not set: registration and market cap reads are disabled.');

  const pool = new Pool({ connectionString: env.DATABASE_URL, max: 5 });
  const db = new Db(pool);
  await db.migrate();

  const engine = new Engine({
    db,
    rpc: env.RPC_URL ? new Rpc(env.RPC_URL) : null,
    quoteConfig: parseQuoteMints(env.QUOTE_MINTS),
    refreshSeconds: Number(env.REFRESH_SECONDS || 120),
    pythMaxAgeSec: Number(env.PYTH_MAX_AGE_SECONDS || 120),
  });
  const app = createApp({ db, engine, adminToken: env.ADMIN_TOKEN });
  const port = Number(env.PORT || 3000);
  const server = app.listen(port, () => console.log(`listening on ${port}`));
  await engine.start();

  const shutdown = () => {
    engine.stop();
    server.close(() => pool.end().then(() => process.exit(0)));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
