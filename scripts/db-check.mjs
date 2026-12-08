#!/usr/bin/env node
/*
 * Pre-flight check for the database in DATABASE_URL (run before migrations, e.g. on Amazon RDS):
 *   - can we reach it, log in and use SSL?
 *   - is it PostgreSQL 18 or newer? (the migrations use uuidv7())
 *   - does the database exist? If not, create it (the RDS master user may).
 * Explains the usual failures in plain words instead of a driver stack trace.
 */
import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) fail('DATABASE_URL is not set (deploy/.env).');

let target;
try {
  target = new URL(url);
} catch {
  fail('DATABASE_URL is not a valid URL. Special characters in the password must be URL-encoded.');
}
const dbName = decodeURIComponent(target.pathname.replace(/^\//, '')) || 'postgres';
const where = `${target.hostname}:${target.port || 5432}`;

function fail(message, hint) {
  console.error(`✗ Database check failed: ${message}`);
  if (hint) console.error(`  ${hint}`);
  process.exit(1);
}

function explain(err) {
  const code = err?.code;
  const msg = err?.message ?? String(err);
  if (code === 'ETIMEDOUT' || code === 'ECONNREFUSED' || /timeout/i.test(msg))
    return fail(`no answer from ${where}.`, "Allow inbound TCP 5432 on the RDS security group from this EC2 instance's security group, and check the endpoint and port.");
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return fail(`the host ${target.hostname} doesn't resolve.`, 'Copy the endpoint from the RDS console (Connectivity & security).');
  if (code === '28P01') return fail('wrong username or password.', 'Fix DATABASE_URL in deploy/.env (URL-encode special characters in the password).');
  if (code === '28000' && /no pg_hba.conf entry|no encryption/i.test(msg)) return fail('the server refused an unencrypted connection.', 'Add ?sslmode=require to DATABASE_URL.');
  if (/self[- ]signed|unable to verify|certificate/i.test(msg))
    return fail(`SSL certificate not trusted (${msg}).`, 'NODE_EXTRA_CA_CERTS must point at the RDS CA bundle (the Docker image sets this up).');
  return fail(msg);
}

async function connect(database) {
  const u = new URL(url);
  u.pathname = `/${encodeURIComponent(database)}`;
  const client = new pg.Client({ connectionString: u.toString(), connectionTimeoutMillis: 10_000 });
  await client.connect();
  return client;
}

let client;
try {
  client = await connect(dbName);
} catch (err) {
  if (err?.code !== '3D000') explain(err);
  // The database doesn't exist yet: create it from the default "postgres" database.
  try {
    const admin = await connect('postgres');
    await admin.query(`CREATE DATABASE "${dbName.replace(/"/g, '""')}"`);
    await admin.end();
    console.log(`✓ Created database "${dbName}"`);
    client = await connect(dbName);
  } catch (e) {
    if (e?.code === '42501') fail(`database "${dbName}" doesn't exist and this user may not create it.`, 'Create it in RDS (or connect as the master user once).');
    explain(e);
  }
}

try {
  const { rows } = await client.query("SELECT current_setting('server_version_num')::int AS num, current_setting('server_version') AS version, current_user AS usr");
  const { num, version, usr } = rows[0];
  if (num < 180000) fail(`PostgreSQL ${version} is too old.`, 'The migrations need PostgreSQL 18 or newer (uuidv7()). Upgrade the RDS instance or create an 18.x one.');
  const ssl = await client.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()').catch(() => ({ rows: [] }));
  const encrypted = ssl.rows[0]?.ssl ? 'SSL' : 'no SSL';
  console.log(`✓ Database OK: PostgreSQL ${version} at ${where}, database "${dbName}", user "${usr}", ${encrypted}`);
} catch (err) {
  explain(err);
} finally {
  await client.end().catch(() => undefined);
}
