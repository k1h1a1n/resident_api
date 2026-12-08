import { config } from 'dotenv';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/**
 * Loads api/.env before any other module is evaluated (imported first in main.ts),
 * so decorators that read process.env at import time see the values.
 * Works whether the API is started from the api folder or from the Nestora root.
 */
const candidates = [resolve(process.cwd(), '.env'), resolve(process.cwd(), 'api/.env'), resolve(__dirname, '../../.env')];
const envFile = candidates.find((p) => existsSync(p));
if (envFile) config({ path: envFile, quiet: true });
process.env['API_ROOT'] ??= envFile ? dirname(envFile) : process.cwd();
