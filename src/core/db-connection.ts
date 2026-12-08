import { Signer } from '@aws-sdk/rds-signer';
import type { PoolConfig } from 'pg';

/**
 * Postgres connection settings for the Prisma pg adapter.
 *
 * Password login: DATABASE_URL as it is.
 * IAM login (DB_IAM_AUTH=true, e.g. Aurora "express configuration", whose internet gateway only accepts
 * IAM): every new connection gets a fresh 15-minute token signed with the AWS credentials found by the
 * default chain (on EC2, the instance's IAM role). The URL then carries no password:
 *   postgresql://postgres@<endpoint>:5432/nestora?sslmode=require
 */
export function dbPoolConfig(databaseUrl: string, iamAuth: boolean): PoolConfig {
  if (!iamAuth) return { connectionString: databaseUrl };

  const url = new URL(databaseUrl);
  const host = url.hostname;
  const port = Number(url.port || 5432);
  const user = decodeURIComponent(url.username) || 'postgres';
  const region = rdsRegion(host);
  if (!region) throw new Error(`DB_IAM_AUTH: can't tell the AWS region from ${host}. Set AWS_REGION.`);
  const signer = new Signer({ hostname: host, port, username: user, region });

  // No connectionString here: pg would replace the password function with the URL's empty password.
  return {
    host,
    port,
    user,
    database: decodeURIComponent(url.pathname.replace(/^\//, '')) || 'postgres',
    password: () => signer.getAuthToken(),
    // IAM tokens only work over SSL. The RDS certificate authorities come from NODE_EXTRA_CA_CERTS.
    ssl: { rejectUnauthorized: true },
  };
}

/** AWS region of an RDS or Aurora endpoint, e.g. ap-southeast-2 in x.abc123.ap-southeast-2.rds.amazonaws.com. */
export function rdsRegion(host: string): string | undefined {
  return /\.([a-z]{2}(?:-gov)?-[a-z]+-\d+)\.rds\.amazonaws\.com$/i.exec(host)?.[1] ?? process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION'];
}
