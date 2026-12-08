import type {
  CommitteeDesignation,
  Flat as FlatDto,
  Occupancy,
  ResidentType,
  Role,
  Society as SocietyDto,
  User as UserDto,
} from '@rm/shared/domain';
import type { Flat, Society, User, Wing } from '../generated/prisma/client';

/** Prisma enums and the shared domain enums hold the same string values; this crosses the boundary. */
export const cast = <T>(value: unknown): T => value as T;

export const iso = (d: Date): string => d.toISOString();
export const isoOpt = (d: Date | null | undefined): string | undefined => (d ? d.toISOString() : undefined);
/** Postgres DATE column (midnight UTC) → "YYYY-MM-DD". */
export const dateOnly = (d: Date): string => d.toISOString().slice(0, 10);
/** "YYYY-MM-DD" → Date for a DATE column. */
export const toDateColumn = (date: string): Date => new Date(`${date}T00:00:00.000Z`);
export const opt = <T>(v: T | null | undefined): T | undefined => (v === null ? undefined : v);

export function toUserDto(u: User): UserDto {
  return {
    id: u.id,
    name: u.name,
    phone: u.phone,
    roles: cast<Role[]>(u.roles),
    residentType: cast<ResidentType | undefined>(opt(u.residentType)),
    flatId: opt(u.flatId),
    designation: cast<CommitteeDesignation | undefined>(opt(u.designation)),
    post: opt(u.post),
    showPhoneInDirectory: u.showPhoneInDirectory,
  };
}

export function toSocietyDto(s: Society, totalFlats: number): SocietyDto {
  return {
    id: s.id,
    name: s.name,
    address: s.address,
    city: s.city,
    totalFlats,
    settings: { visitorApprovalTimeoutSec: s.approvalTimeoutSec, billDueDay: s.billDueDay },
  };
}

export function toFlatDto(f: Flat & { wing: Wing }): FlatDto {
  return {
    id: f.id,
    wingId: f.wingId,
    wingName: f.wing.name,
    label: f.label,
    floor: f.floor,
    areaSqft: f.areaSqft,
    occupancy: cast<Occupancy>(f.occupancy),
  };
}

const DESIGNATION_LABEL: Record<string, string> = {
  CHAIRMAN: 'Chairman',
  SECRETARY: 'Secretary',
  TREASURER: 'Treasurer',
  MEMBER: 'Committee member',
};

/** "Anil Deshpande (Secretary)", "Ramesh Yadav (Main Gate)". */
export function displayName(u: Pick<User, 'name' | 'designation' | 'post'>): string {
  if (u.designation) return `${u.name} (${DESIGNATION_LABEL[u.designation]})`;
  if (u.post) return `${u.name} (${u.post})`;
  return u.name;
}
