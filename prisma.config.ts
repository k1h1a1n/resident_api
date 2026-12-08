import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// Prisma CLI config. Run Prisma commands from the api folder (the npm scripts do) so .env is found.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    // tsx reads tsconfig.json, so the seed's @rm/shared/* imports resolve to src/shared.
    seed: 'tsx prisma/seed.ts',
  },
  datasource: {
    url: process.env['DATABASE_URL'],
  },
});
