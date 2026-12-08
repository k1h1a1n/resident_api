#!/usr/bin/env node
/*
 * Runs a command against the database in DATABASE_URL. With DB_IAM_AUTH=true it first signs an AWS IAM
 * token (valid 15 minutes) and passes it to the command as the URL's password, so tools that only take
 * a connection URL (Prisma migrate, the database check) can sign in to Aurora with IAM.
 *
 *   node scripts/with-db-auth.mjs npx prisma migrate deploy
 */
import { spawnSync } from 'node:child_process';

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  console.error('Usage: node scripts/with-db-auth.mjs <command> [args…]');
  process.exit(2);
}

if (['true', '1'].includes(process.env.DB_IAM_AUTH ?? '')) {
  const raw = process.env.DATABASE_URL;
  if (!raw) {
    console.error('✗ DATABASE_URL is not set (deploy/.env).');
    process.exit(1);
  }
  const url = new URL(raw);
  const host = url.hostname;
  const port = Number(url.port || 5432);
  const username = decodeURIComponent(url.username) || 'postgres';
  const region =
    /\.([a-z]{2}(?:-gov)?-[a-z]+-\d+)\.rds\.amazonaws\.com$/i.exec(host)?.[1] ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
  if (!region) {
    console.error(`✗ Can't tell the AWS region from ${host}. Set AWS_REGION in deploy/.env.`);
    process.exit(1);
  }
  try {
    const { Signer } = await import('@aws-sdk/rds-signer');
    const token = await new Signer({ hostname: host, port, username, region }).getAuthToken();
    url.username = encodeURIComponent(username);
    // Fully encoded: the token contains & = / % characters that must survive URL parsing.
    url.password = encodeURIComponent(token);
    process.env.DATABASE_URL = url.toString();
  } catch (err) {
    console.error(`✗ Couldn't create an IAM sign-in token: ${err instanceof Error ? err.message : err}`);
    console.error("  This server needs AWS credentials: attach an IAM role with rds-db:connect to the EC2 instance");
    console.error('  (see deploy/README.md, "Aurora with IAM sign-in").');
    process.exit(1);
  }
}

const result = spawnSync(cmd, args, { stdio: 'inherit', env: process.env });
if (result.error) {
  console.error(`✗ ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
