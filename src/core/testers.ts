/**
 * Real people who test the demo society with their own phone numbers.
 *
 * The numbers stay out of the code (the repository is public): they come from the SEED_TESTERS
 * setting in .env (deploy/.env on the server), for example
 *   SEED_TESTERS=Jitendra:+919800000001,Afzal:9800000002,Niks:+91 98000 00003
 * `npm run db:seed` (or `./deploy.sh seed`) makes each one the owner of their own flat, in the
 * order listed, and the API never uses them as simulated neighbours.
 */

export interface Tester {
  name: string;
  /** E.164, e.g. +919800000001: the form the app sends when signing in. */
  phone: string;
  flatLabel: string;
}

/**
 * Owner-occupied flats with no named demo resident: the seed replaces the generated owner with a
 * tester. scripts/smoke.mjs leaves these flats alone, so keep its copy of this list in step.
 */
export const TESTER_FLAT_LABELS = ['A-103', 'A-202', 'A-203', 'A-301', 'A-302', 'A-401', 'A-402'] as const;

/** Accepts +91 98000 00001, 9800000001, 919800000001 or 09800000001; Indian numbers get +91. */
export function normalizePhone(raw: string): string | undefined {
  const compact = raw.replace(/[\s()-]/g, '');
  const digits = compact.replace(/^\+/, '');
  if (!/^\d+$/.test(digits)) return undefined;
  if (compact.startsWith('+')) return digits.length >= 10 && digits.length <= 15 ? `+${digits}` : undefined;
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `+91${digits.slice(1)}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return undefined;
}

/** Parses SEED_TESTERS ("Name:phone,Name:phone"). Throws with a readable message on a bad entry. */
export function parseTesters(raw: string | undefined): Tester[] {
  const entries = (raw ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  if (entries.length > TESTER_FLAT_LABELS.length) {
    throw new Error(`SEED_TESTERS lists ${entries.length} people; at most ${TESTER_FLAT_LABELS.length} are supported`);
  }
  const seen = new Set<string>();
  return entries.map((entry, i) => {
    const sep = entry.lastIndexOf(':');
    const name = sep > 0 ? entry.slice(0, sep).trim() : '';
    const phone = sep > 0 ? normalizePhone(entry.slice(sep + 1)) : undefined;
    if (!name || !phone) {
      throw new Error(`SEED_TESTERS entry ${i + 1} ("${entry}") must look like Name:+919800000001`);
    }
    if (seen.has(phone)) throw new Error(`SEED_TESTERS lists ${phone} twice`);
    seen.add(phone);
    return { name, phone, flatLabel: TESTER_FLAT_LABELS[i] };
  });
}
