import { Injectable } from '@nestjs/common';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { parseTesters, type Tester } from '../core/testers';

const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  CORS_ORIGINS: z.string().default('http://localhost:8100'),
  JWT_ACCESS_SECRET: z.string().min(16, 'JWT_ACCESS_SECRET must be at least 16 characters'),
  JWT_REFRESH_PEPPER: z.string().min(16, 'JWT_REFRESH_PEPPER must be at least 16 characters'),
  JWT_ACCESS_TTL_SEC: z.coerce.number().int().positive().default(900),
  REFRESH_TTL_DAYS: z.coerce.number().int().positive().default(30),
  OTP_DEV_CODE: z
    .string()
    .optional()
    .refine((v) => !v || /^\d{6}$/.test(v), 'OTP_DEV_CODE must be 6 digits'),
  UPLOAD_DIR: z.string().default('uploads'),
  UPLOAD_SIGNING_SECRET: z.string().min(16, 'UPLOAD_SIGNING_SECRET must be at least 16 characters'),
  RAZORPAY_KEY_ID: z.string().optional().default(''),
  RAZORPAY_KEY_SECRET: z.string().optional().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().min(8, 'RAZORPAY_WEBHOOK_SECRET is required'),
  OTP_REQUESTS_PER_MIN: z.coerce.number().int().positive().optional(),
  DEV_TOOLS: bool,
  /**
   * With DEV_TOOLS: seeded neighbours vote in open polls, reply in chat, answer visitors and move
   * complaints along on their own. Off by default, so real testers only see each other's actions.
   * Can also be switched at runtime from the app's Demo Controls.
   */
  SIMULATE_NEIGHBOURS: bool,
  /** Real testers, "Name:phone,Name:phone" (see core/testers.ts). Kept out of the repository. */
  SEED_TESTERS: z
    .string()
    .optional()
    .superRefine((v, ctx) => {
      try {
        parseTesters(v);
      } catch (e) {
        ctx.addIssue({ code: 'custom', message: e instanceof Error ? e.message : String(e) });
      }
    }),
  /** Sign in to the database with AWS IAM tokens instead of a password (Aurora express configuration). */
  DB_IAM_AUTH: bool,
});

type Env = z.infer<typeof schema>;

/** Typed, validated settings. The app refuses to start on a bad or unsafe configuration. */
@Injectable()
export class AppConfig {
  private readonly env: Env;

  constructor() {
    const parsed = schema.safeParse(process.env);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
      throw new Error(`Invalid configuration (api/.env):\n${issues}`);
    }
    this.env = parsed.data;
    if (this.isProduction && (this.env.DEV_TOOLS || this.env.OTP_DEV_CODE)) {
      throw new Error('DEV_TOOLS and OTP_DEV_CODE must not be set in production');
    }
  }

  get isProduction(): boolean {
    return this.env.NODE_ENV === 'production';
  }
  get port(): number {
    return this.env.PORT;
  }
  get databaseUrl(): string {
    return this.env.DATABASE_URL;
  }
  get dbIamAuth(): boolean {
    return this.env.DB_IAM_AUTH;
  }
  get corsOrigins(): string[] {
    return this.env.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
  }
  get jwtAccessSecret(): string {
    return this.env.JWT_ACCESS_SECRET;
  }
  get refreshPepper(): string {
    return this.env.JWT_REFRESH_PEPPER;
  }
  get accessTtlSec(): number {
    return this.env.JWT_ACCESS_TTL_SEC;
  }
  get refreshTtlDays(): number {
    return this.env.REFRESH_TTL_DAYS;
  }
  /** Fixed OTP for local development only. */
  get otpDevCode(): string | undefined {
    return this.isProduction ? undefined : this.env.OTP_DEV_CODE || undefined;
  }
  get uploadDir(): string {
    const dir = this.env.UPLOAD_DIR;
    return isAbsolute(dir) ? dir : resolve(process.env['API_ROOT'] ?? process.cwd(), dir);
  }
  get uploadSigningSecret(): string {
    return this.env.UPLOAD_SIGNING_SECRET;
  }
  get razorpay(): { keyId: string; keySecret: string; webhookSecret: string; enabled: boolean } {
    const { RAZORPAY_KEY_ID: keyId, RAZORPAY_KEY_SECRET: keySecret, RAZORPAY_WEBHOOK_SECRET: webhookSecret } = this.env;
    return { keyId, keySecret, webhookSecret, enabled: !!keyId && !!keySecret };
  }
  get devTools(): boolean {
    return !this.isProduction && this.env.DEV_TOOLS;
  }
  /** Starting value of the neighbour simulation (DEV_TOOLS only); the app can switch it. */
  get simulateNeighbours(): boolean {
    return this.devTools && this.env.SIMULATE_NEIGHBOURS;
  }
  get testers(): Tester[] {
    return parseTesters(this.env.SEED_TESTERS);
  }
}
