#!/usr/bin/env node
/*
 * Pre-flight check for the database in DATABASE_URL (run before migrations, e.g. on Amazon RDS):
 *   - can we reach it, log in and use SSL?
 *   - is it PostgreSQL 13 or newer? The migrations use uuidv7(), built into 18; on 13–17 an
 *     equivalent SQL function is added first.
 *   - does the database exist? If not, create it (the RDS master user may).
 * With IAM sign-in (DB_IAM_AUTH=true) run it through scripts/with-db-auth.mjs, which supplies the token.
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
    return fail(
      `no answer from ${where}.`,
      "Check the endpoint and port. For a database in a VPC, allow inbound TCP 5432 on its security group from this EC2 instance's security group.",
    );
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return fail(`the host ${target.hostname} doesn't resolve.`, 'Copy the endpoint from the RDS console (Connectivity & security).');
  if (code === '28P01') return fail('wrong username or password.', 'Fix DATABASE_URL in deploy/.env (URL-encode special characters in the password).');
  if (/PAM authentication failed/i.test(msg))
    return fail(
      'the database refused the IAM sign-in token.',
      "The EC2 instance's IAM role needs rds-db:connect for this database user, and the user must be the one in DATABASE_URL (see deploy/README.md).",
    );
  if (code === '28000' && /no pg_hba.conf entry|no encryption/i.test(msg)) return fail('the server refused an unencrypted connection.', 'Add ?sslmode=require to DATABASE_URL.');
  if (/self[- ]signed|unable to verify|certificate/i.test(msg))
    return fail(`SSL certificate not trusted (${msg}).`, 'NODE_EXTRA_CA_CERTS must point at the RDS CA bundle (the Docker image sets this up).');
  return fail(msg);
}

async function connect(database) {
  const u = new URL(url);
  u.pathname = `/${encodeURIComponent(database)}`;
  // Generous timeout: an Aurora Serverless database that scaled to zero takes a while to resume.
  const client = new pg.Client({ connectionString: u.toString(), connectionTimeoutMillis: 60_000 });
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
  if (num < 130000) fail(`PostgreSQL ${version} is too old.`, 'Use PostgreSQL 18 (13 is the minimum).');
  if (num < 180000) {
    // uuidv7() is built into PostgreSQL 18. Before that, add the same thing as a SQL function:
    // a random (v4) UUID with the first 48 bits replaced by the Unix time in ms and the version set to 7.
    await client.query(`
      CREATE OR REPLACE FUNCTION public.uuidv7() RETURNS uuid LANGUAGE sql VOLATILE PARALLEL SAFE AS $$
        SELECT encode(
          set_bit(set_bit(
            overlay(uuid_send(gen_random_uuid())
              PLACING substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
              FROM 1 FOR 6),
            52, 1), 53, 1),
          'hex')::uuid
      $$`);
    console.log(`✓ PostgreSQL ${version}: added a uuidv7() function (built into PostgreSQL 18)`);
  }
  const ssl = await client.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()').catch(() => ({ rows: [] }));
  const encrypted = ssl.rows[0]?.ssl ? 'SSL' : 'no SSL';
  console.log(`✓ Database OK: PostgreSQL ${version} at ${where}, database "${dbName}", user "${usr}", ${encrypted}`);
} catch (err) {
  explain(err);
} finally {
  await client.end().catch(() => undefined);
}
