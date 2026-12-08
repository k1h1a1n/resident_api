/**
 * Seeds the demo society "Green Valley Residency, Pune" from @rm/shared/demo-data (the same
 * data the in-browser mock serves), plus what a real database needs: a resident for every
 * occupied flat, real ballots, notice reads and service ratings matching the demo numbers.
 *
 * Also adds the Nestora personas (the rest of the Sharma family in A-101 and the Accounts,
 * Facility Manager, Platform Admin and Wealth Advisor logins) via extendSeed, and the real
 * testers listed in SEED_TESTERS (see src/core/testers.ts), each as the owner of a flat.
 *
 * Run: npm run db:seed (wipes and reloads the dev database).
 */
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { buildDemoExpenses, buildSeed, createRng, extendSeed, NESTORA_PHONES, PERSONA_PHONES } from '@rm/shared/demo-data';
import { NoticeAudience as NA, Occupancy as OC, PollEligibility as PE, PollType as PT, VoteScope as VS } from '@rm/shared/domain';
import { createHash } from 'node:crypto';
import { dbPoolConfig } from '../src/core/db-connection';
import { parseTesters, type Tester } from '../src/core/testers';
import { PrismaClient, type Prisma } from '../src/generated/prisma/client';

const prisma = new PrismaClient({
  adapter: new PrismaPg(dbPoolConfig(process.env['DATABASE_URL']!, ['true', '1'].includes(process.env['DB_IAM_AUTH'] ?? ''))),
});

/** Deterministic UUID (v5-style) so reseeding keeps the same ids. */
function uid(key: string): string {
  const h = createHash('sha1').update(`resident-management-demo:${key}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

const FIRST_M = ['Rohit', 'Ajay', 'Vivek', 'Sachin', 'Mahesh', 'Ankit', 'Tushar', 'Omkar', 'Yash', 'Pranav', 'Ritesh', 'Saurabh'];
const FIRST_F = ['Pallavi', 'Komal', 'Shweta', 'Rupali', 'Ketaki', 'Gauri', 'Mrunal', 'Sayali', 'Prachi', 'Vaishali', 'Ankita', 'Sonal'];
const LAST = ['Kale', 'Thakur', 'Bapat', 'Ranade', 'Mane', 'Shinde', 'Wagh', 'More', 'Karve', 'Lele', 'Pandit', 'Ghosh', 'Pillai', 'Saxena'];
const date = (s: string) => new Date(s);
const dateCol = (d: string) => new Date(`${d}T00:00:00.000Z`);

async function main(): Promise<void> {
  const now = new Date();
  const s = extendSeed(buildSeed(now));

  // Real testers (SEED_TESTERS): each replaces the generated owner of one flat.
  const testers = parseTesters(process.env['SEED_TESTERS']);
  const testerByFlat = new Map<string, Tester>();
  for (const t of testers) {
    const flat = s.flats.find((f) => f.label === t.flatLabel);
    if (!flat || flat.occupancy !== OC.OwnerOccupied || s.users.some((u) => u.flatId === flat.id)) {
      throw new Error(`Flat ${t.flatLabel} is not free for a tester; update TESTER_FLAT_LABELS in src/core/testers.ts`);
    }
    testerByFlat.set(flat.id, t);
  }
  const rng = createRng(4242);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rng.next() * xs.length)];
  const shuffle = <T>(xs: T[]) => {
    const a = [...xs];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rng.next() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };

  // ── Wipe ───────────────────────────────────────────────────────────────
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((t) => `"${t.tablename}"`).join(', ')} CASCADE`);

  // ── Society, wings, flats ──────────────────────────────────────────────
  const societyId = uid('society');
  await prisma.society.create({
    data: { id: societyId, name: s.society.name, address: s.society.address, city: s.society.city, approvalTimeoutSec: 60, billDueDay: s.society.settings.billDueDay },
  });
  await prisma.wing.createMany({ data: s.wings.map((w) => ({ id: uid(w.id), societyId, name: w.name, floors: w.floors })) });
  await prisma.flat.createMany({
    data: s.flats.map((f) => ({ id: uid(f.id), societyId, wingId: uid(f.wingId), label: f.label, floor: f.floor, areaSqft: f.areaSqft, occupancy: f.occupancy })),
  });
  const flatByMockId = new Map(s.flats.map((f) => [f.id, f]));

  // ── Users: demo users + a resident for every other occupied flat (+ some spouses) ──
  type NewUser = Prisma.UserCreateManyInput & { mockId?: string };
  const users: NewUser[] = s.users.map((u) => ({
    id: uid(u.id),
    mockId: u.id,
    societyId,
    name: u.name,
    phone: u.phone,
    roles: u.roles,
    residentType: u.residentType ?? null,
    flatId: u.flatId ? uid(u.flatId) : null,
    designation: u.designation ?? null,
    post: u.post ?? null,
    showPhoneInDirectory: u.showPhoneInDirectory,
    lastSeenAt: new Date(now.getTime() - rng.int(5, 600) * 60_000),
  }));
  const members: Prisma.FlatMemberCreateManyInput[] = s.members.map((m) => ({
    id: uid(m.id),
    societyId,
    flatId: uid(m.flatId),
    userId: m.userId ? uid(m.userId) : null,
    name: m.name,
    relation: m.relation,
    phone: m.phone ?? null,
    createdAt: date(m.addedAt),
  }));
  for (const [flatId, t] of testerByFlat) {
    const id = uid(`tester-${flatId}`);
    users.push({
      id, societyId, name: t.name, phone: t.phone, roles: ['RESIDENT'], residentType: 'OWNER', flatId: uid(flatId),
      showPhoneInDirectory: false, lastSeenAt: now,
    });
    members.push({ id: uid(`testerm-${flatId}`), societyId, flatId: uid(flatId), userId: id, name: t.name, relation: 'OWNER', phone: t.phone, createdAt: new Date(now.getTime() - 400 * 86_400_000) });
  }
  const flatsWithUser = new Set([...s.users.filter((u) => u.flatId).map((u) => u.flatId!), ...testerByFlat.keys()]);
  let phoneSeq = 0;
  const nextPhone = () => `+9197${String(30000000 + phoneSeq++ * 137).padStart(8, '0')}`;
  for (const f of s.flats.filter((x) => x.occupancy !== OC.Vacant && !flatsWithUser.has(x.id))) {
    const tenant = f.occupancy === OC.Rented;
    const male = rng.chance(0.5);
    const last = tenant ? pick(LAST) : s.ownerNames[f.id].split(' ').slice(-1)[0];
    const name = tenant ? `${pick(male ? FIRST_M : FIRST_F)} ${last}` : s.ownerNames[f.id];
    const id = uid(`bg-${f.id}`);
    const phone = nextPhone();
    users.push({
      id, societyId, name, phone, roles: ['RESIDENT'], residentType: tenant ? 'TENANT' : 'OWNER', flatId: uid(f.id),
      showPhoneInDirectory: rng.chance(0.7), lastSeenAt: new Date(now.getTime() - rng.int(5, 2000) * 60_000),
    });
    members.push({ id: uid(`bgm-${f.id}`), societyId, flatId: uid(f.id), userId: id, name, relation: tenant ? 'TENANT' : 'OWNER', phone, createdAt: new Date(now.getTime() - 400 * 86_400_000) });
    if (tenant) {
      members.push({ id: uid(`bgo-${f.id}`), societyId, flatId: uid(f.id), name: s.ownerNames[f.id], relation: 'OWNER', createdAt: new Date(now.getTime() - 800 * 86_400_000) });
    }
    if (rng.chance(0.45)) {
      const spouseId = uid(`bgs-${f.id}`);
      const spouseName = `${pick(male ? FIRST_F : FIRST_M)} ${last}`;
      const spousePhone = nextPhone();
      users.push({
        id: spouseId, societyId, name: spouseName, phone: spousePhone, roles: ['RESIDENT'], residentType: 'FAMILY', flatId: uid(f.id),
        showPhoneInDirectory: rng.chance(0.5), lastSeenAt: new Date(now.getTime() - rng.int(5, 3000) * 60_000),
      });
      members.push({ id: uid(`bgsm-${f.id}`), societyId, flatId: uid(f.id), userId: spouseId, name: spouseName, relation: 'SPOUSE', phone: spousePhone, createdAt: new Date(now.getTime() - 380 * 86_400_000) });
    }
  }
  await prisma.user.createMany({ data: users.map(({ mockId: _m, ...u }) => u) });
  await prisma.flatMember.createMany({ data: members });

  // Demo logins and testers are kept out of the simulated numbers (ballots, reads, ratings) so they start clean.
  const personaPhones = new Set<string>([...Object.values(PERSONA_PHONES), ...Object.values(NESTORA_PHONES), ...testers.map((t) => t.phone)]);
  const personaIds = new Set(users.filter((u) => personaPhones.has(u.phone)).map((u) => u.id));
  const personaFlats = new Set(users.filter((u) => personaPhones.has(u.phone) && u.flatId).map((u) => u.flatId!));
  const residents = users.filter((u) => (u.roles as string[]).includes('RESIDENT') && u.flatId);
  const residentsByFlat = new Map<string, NewUser[]>();
  for (const u of residents) residentsByFlat.set(u.flatId!, [...(residentsByFlat.get(u.flatId!) ?? []), u]);

  // ── Vehicles, parking, registrations ───────────────────────────────────
  await prisma.vehicle.createMany({
    data: s.vehicles.map((v) => ({ id: uid(v.id), societyId, flatId: uid(v.flatId), type: v.type, number: v.number, model: v.model, parkingSlot: v.parkingSlot ?? null })),
  });
  const slots: Prisma.ParkingSlotCreateManyInput[] = [];
  for (const [flatId, list] of Object.entries(s.parking)) {
    for (const entry of list) {
      const m = /^(\S+) \((.+)\)$/.exec(entry);
      if (m) slots.push({ id: uid(`slot-${m[1]}`), societyId, flatId: uid(flatId), code: m[1], kind: m[2] });
    }
  }
  await prisma.parkingSlot.createMany({ data: slots });
  await prisma.registration.createMany({
    data: s.registrations.map((r) => ({
      id: uid(r.id), societyId, name: r.name, phone: r.phone, flatLabel: r.flatLabel, residentType: r.residentType, documentName: r.documentName, status: r.status, submittedAt: date(r.submittedAt),
    })),
  });

  // ── Staff, contacts, services, emergency ───────────────────────────────
  await prisma.staff.createMany({ data: s.staff.map((m) => ({ id: uid(m.id), societyId, name: m.name, role: m.role, phone: m.phone })) });
  await prisma.societyContact.createMany({
    data: s.contacts.filter((c) => c.id === 'c-office' || c.id === 'c-gate').map((c, i) => ({ id: uid(c.id), societyId, name: c.name, role: c.role, phone: c.phone, position: i })),
  });
  await prisma.serviceListing.createMany({
    data: s.services.map((v) => ({ id: uid(v.id), societyId, name: v.name, category: v.category, phone: v.phone, address: v.address, distanceKm: v.distanceKm })),
  });
  const raters = residents.filter((u) => !personaIds.has(u.id!));
  const ratings: Prisma.ServiceRatingCreateManyInput[] = [];
  for (const v of s.services) {
    for (const u of shuffle(raters).slice(0, Math.min(v.ratingCount, raters.length))) {
      const value = Math.max(1, Math.min(5, Math.round(v.rating + (rng.next() + rng.next() - 1) * 1.2)));
      ratings.push({ serviceId: uid(v.id), userId: u.id!, rating: value });
    }
  }
  await prisma.serviceRating.createMany({ data: ratings });
  await prisma.emergencyContact.createMany({
    data: s.emergency.map((e, i) => ({ id: uid(e.id), societyId, label: e.label, number: e.number, kind: e.kind, note: e.note ?? null, position: i })),
  });

  // ── Notices with realistic read/acknowledgement counts ─────────────────
  const anilId = uid('u-anil');
  for (const n of s.notices) {
    await prisma.notice.create({
      data: {
        id: uid(n.id), societyId, title: n.title, body: n.body, category: n.category, audience: n.audience, wingNames: n.wingNames ?? [],
        pinned: n.pinned, requiresAck: n.requiresAck, publishedAt: date(n.publishedAt), notifiedAt: date(n.publishedAt),
        expiresAt: n.expiresAt ? date(n.expiresAt) : null, targetCount: n.targetCount, postedBy: n.postedBy,
        createdById: n.postedBy.startsWith('Anil') ? anilId : null,
        attachments: { create: n.attachments.map((a) => ({ id: uid(a.id), name: a.name, kind: a.kind, previewUrl: a.previewUrl, sizeKb: a.sizeKb, pages: a.pages ?? null })) },
      },
    });
    const targets = s.flats.filter((f) => {
      if (personaFlats.has(uid(f.id))) return false;
      switch (n.audience) {
        case NA.All:
          return f.occupancy !== OC.Vacant;
        case NA.Wing:
          return f.occupancy !== OC.Vacant && !!n.wingNames?.includes(f.wingName);
        case NA.Owners:
          return (residentsByFlat.get(uid(f.id)) ?? []).some((u) => u.residentType === 'OWNER');
        case NA.Tenants:
          return f.occupancy === OC.Rented;
      }
    });
    const readers = shuffle(targets).slice(0, Math.min(n.readCount, targets.length));
    const published = date(n.publishedAt).getTime();
    const reads: Prisma.NoticeReadCreateManyInput[] = readers.map((f, i) => {
      const readAt = new Date(published + rng.next() * Math.max(60_000, now.getTime() - published));
      return { noticeId: uid(n.id), flatId: uid(f.id), readAt, acknowledgedAt: n.requiresAck && i < n.ackCount ? readAt : null };
    });
    for (const flatId of n.readFlatIds) reads.push({ noticeId: uid(n.id), flatId: uid(flatId), readAt: new Date(published + 3_600_000) });
    await prisma.noticeRead.createMany({ data: reads, skipDuplicates: true });
  }

  // ── Visitors, invitations, daily help ──────────────────────────────────
  await prisma.visitor.createMany({
    data: s.visitors.map((v) => ({
      id: uid(v.id), societyId, flatId: uid(v.flatId), name: v.name, phone: v.phone ?? null, purpose: v.purpose, company: v.company ?? null,
      status: v.status, createdAt: date(v.createdAt), approvalExpiresAt: v.approvalExpiresAt ? date(v.approvalExpiresAt) : null,
      respondedAt: v.respondedAt ? date(v.respondedAt) : null, respondedBy: v.respondedBy ?? null,
      checkInAt: v.checkInAt ? date(v.checkInAt) : null, checkOutAt: v.checkOutAt ? date(v.checkOutAt) : null, loggedBy: v.loggedBy ?? null,
    })),
  });
  await prisma.preApproval.createMany({
    data: s.preApprovals.map((p) => ({
      id: uid(p.id), societyId, flatId: uid(p.flatId), guestName: p.guestName, guestPhone: p.guestPhone ?? null, validOn: dateCol(p.validOn), code: p.code,
      createdAt: date(p.createdAt), createdById: residentsByFlat.get(uid(p.flatId))?.[0]?.id ?? null,
    })),
  });
  for (const h of s.dailyHelp) {
    await prisma.dailyHelp.create({
      data: {
        id: uid(h.id), societyId, name: h.name, type: h.type, phone: h.phone, isInside: h.isInside,
        lastInAt: h.lastInAt ? date(h.lastInAt) : null, lastOutAt: h.lastOutAt ? date(h.lastOutAt) : null,
        flats: { create: h.flatIds.map((flatId, position) => ({ flatId: uid(flatId), position })) },
      },
    });
  }

  // ── Billing: rule, 6 months of bills, payments, receipt counters ───────
  await prisma.billingRule.create({
    data: {
      id: uid('rule-1'), societyId, ratePerSqftPaise: 300, dueDay: s.society.settings.billDueDay, lateFeePaise: s.lateFeeRule.flatFeePaise, graceDays: s.lateFeeRule.graceDays,
      fixedCharges: [{ label: 'Sinking fund', amountPaise: 50000 }, { label: 'Water charges', amountPaise: 35000 }],
    },
  });
  await prisma.bill.createMany({
    data: s.bills.map((b) => ({ id: uid(b.id), societyId, flatId: uid(b.flatId), period: b.period, periodLabel: b.periodLabel, dueDate: dateCol(b.dueDate), amountPaise: b.amountPaise })),
  });
  await prisma.billItem.createMany({
    data: s.bills.flatMap((b) => b.lineItems.map((li, position) => ({ id: uid(`${b.id}-li-${position}`), billId: uid(b.id), label: li.label, amountPaise: li.amountPaise, position }))),
  });
  const billById = new Map(s.bills.map((b) => [b.id, b]));
  await prisma.payment.createMany({
    data: s.payments.map((p) => ({
      id: uid(p.id), societyId, billId: uid(p.billId), flatId: uid(p.flatId), amountPaise: p.amountPaise,
      lateFeePaise: billById.get(p.billId)?.frozenLateFeePaise ?? 0, method: p.method, status: 'CAPTURED' as const,
      reference: p.reference, receiptNo: p.receiptNo, gateway: p.method === 'CASH' || p.method === 'CHEQUE' ? 'manual' : 'dev',
      paidAt: date(p.paidAt), paidByName: testerByFlat.get(p.flatId)?.name ?? p.paidBy, paidById: residentsByFlat.get(uid(p.flatId))?.[0]?.id ?? null, createdAt: date(p.paidAt),
    })),
  });
  const receiptMax = new Map<string, number>();
  for (const p of s.payments) {
    const m = /\/(\d{4}-\d{2})\/(\d+)$/.exec(p.receiptNo);
    if (m) receiptMax.set(m[1], Math.max(receiptMax.get(m[1]) ?? 0, Number(m[2])));
  }
  await prisma.counter.createMany({
    data: [
      ...[...receiptMax].map(([fy, value]) => ({ societyId, key: `receipt:${fy}`, value })),
      { societyId, key: 'ticket', value: s.seq.ticket - 1 },
    ],
  });

  // ── Expenses (Funds & Accounts) ────────────────────────────────────────
  const treasurer = s.users.find((u) => u.designation === 'TREASURER');
  await prisma.expense.createMany({
    data: buildDemoExpenses(now).map((e) => ({
      id: uid(e.id), societyId, category: e.category, vendor: e.vendor, amountPaise: e.amountPaise, spentOn: dateCol(e.spentOn),
      notes: e.notes ?? null, createdById: treasurer ? uid(treasurer.id) : null, createdAt: date(e.createdAt),
    })),
  });

  // ── Polls with real ballots matching the demo participation ────────────
  const ballots: Prisma.PollBallotCreateManyInput[] = [];
  const choices: Prisma.PollBallotChoiceCreateManyInput[] = [];
  for (const p of s.polls) {
    await prisma.poll.create({
      data: {
        id: uid(p.id), societyId, title: p.title, description: p.description ?? null, type: p.type, eligibility: p.eligibility, voteScope: p.voteScope,
        anonymous: p.anonymous, resultVisibility: p.resultVisibility, allowVoteChange: p.allowVoteChange, startsAt: date(p.startsAt), endsAt: date(p.endsAt),
        quorumPercent: p.quorumPercent ?? null, createdBy: p.createdBy, createdAt: date(p.startsAt),
        options: { create: p.options.map((o, position) => ({ id: uid(o.id), label: o.label, position })) },
      },
    });
    const owners = p.eligibility === PE.OwnersOnly;
    const eligibleUser = (u: NewUser) => !personaIds.has(u.id!) && (!owners || u.residentType === 'OWNER');
    let voters: NewUser[];
    let apiEligible: number;
    if (p.voteScope === VS.PerFlat) {
      apiEligible = owners ? s.flats.length : s.flats.filter((f) => f.occupancy !== OC.Vacant).length;
      voters = [...residentsByFlat.entries()]
        .filter(([flatId]) => !personaFlats.has(flatId))
        .map(([, list]) => list.find(eligibleUser))
        .filter((u): u is NewUser => !!u);
    } else {
      apiEligible = residents.filter((u) => !owners || u.residentType === 'OWNER').length;
      voters = residents.filter(eligibleUser);
    }
    const target = Math.min(voters.length, Math.round((p.participantCount / p.eligibleCount) * apiEligible));
    const total = p.options.reduce((sum, o) => sum + o.votes, 0) || 1;
    const weighted = () => {
      let r = rng.next() * total;
      return p.options.find((o) => (r -= o.votes) < 0) ?? p.options[0];
    };
    const start = date(p.startsAt).getTime();
    const end = Math.min(now.getTime(), date(p.endsAt).getTime());
    for (const voter of shuffle(voters).slice(0, target)) {
      const ballotId = uid(`ballot-${p.id}-${voter.id}`);
      ballots.push({
        id: ballotId, pollId: uid(p.id), userId: voter.id!, flatId: voter.flatId ?? null,
        flatLock: p.voteScope === VS.PerFlat ? voter.flatId : null, createdAt: new Date(start + rng.next() * Math.max(1, end - start)),
      });
      const chosen = new Set([weighted().id]);
      if (p.type === PT.MultipleChoice && rng.chance(0.6)) chosen.add(weighted().id);
      for (const optionId of chosen) choices.push({ ballotId, optionId: uid(optionId) });
    }
    for (const [mockUserId, optionIds] of Object.entries(p.votesByUser)) {
      const ballotId = uid(`ballot-${p.id}-${mockUserId}`);
      const u = users.find((x) => x.mockId === mockUserId);
      if (!u) continue;
      ballots.push({ id: ballotId, pollId: uid(p.id), userId: u.id!, flatId: u.flatId ?? null, flatLock: p.voteScope === VS.PerFlat ? u.flatId : null, createdAt: new Date(start + 3_600_000) });
      for (const optionId of optionIds) choices.push({ ballotId, optionId: uid(optionId) });
    }
  }
  await prisma.pollBallot.createMany({ data: ballots });
  await prisma.pollBallotChoice.createMany({ data: choices, skipDuplicates: true });

  // ── Complaints ─────────────────────────────────────────────────────────
  for (const c of s.complaints) {
    await prisma.complaint.create({
      data: {
        id: uid(c.id), societyId, ticketNo: c.ticketNo, title: c.title, description: c.description, category: c.category, scope: c.scope,
        flatId: uid(c.flatId), raisedById: uid(c.raisedByUserId), raisedByName: c.raisedBy, photoUrls: c.photoUrls, status: c.status,
        assignedToId: c.assignedTo ? uid(c.assignedTo.id) : null, rating: c.rating ?? null, createdAt: date(c.createdAt),
        updates: { create: c.updates.map((u, i) => ({ id: uid(`${c.id}-u-${i}`), status: u.status, note: u.note ?? null, by: u.by, at: date(u.at) })) },
      },
    });
  }

  // ── Chat: wing groups include every resident of the wing ───────────────
  const wingOfFlat = new Map(s.flats.map((f) => [uid(f.id), f.wingName]));
  for (const conv of s.chat.conversations) {
    const msgs = s.chat.messages[conv.id] ?? [];
    let memberIds: string[];
    if (conv.groupKind === 'WING') {
      const wing = conv.title.replace(/^Wing (\w+).*/, '$1');
      memberIds = residents.filter((u) => wingOfFlat.get(u.flatId!) === wing).map((u) => u.id!);
    } else {
      memberIds = conv.memberIds.map((m) => uid(m));
    }
    const lastAt = msgs.length ? date(msgs[msgs.length - 1].createdAt) : now;
    await prisma.conversation.create({
      data: {
        id: uid(conv.id), societyId, type: conv.type, title: conv.type === 'GROUP' ? conv.title : null, subtitle: conv.subtitle ?? null,
        groupKind: conv.groupKind ?? null, directKey: conv.type === 'DIRECT' ? memberIds.slice().sort().join(':') : null, lastMessageAt: lastAt,
        members: {
          create: memberIds.map((userId) => {
            const mock = users.find((u) => u.id === userId)?.mockId;
            const seen = mock ? s.chat.lastRead[`${mock}|${conv.id}`] : undefined;
            const at = seen ? date(seen) : lastAt;
            return { userId, lastReadAt: at, lastDeliveredAt: at };
          }),
        },
      },
    });
    await prisma.message.createMany({
      data: msgs.map((m) => ({ id: uid(m.id), conversationId: uid(conv.id), senderId: uid(m.senderId), clientId: m.clientId, kind: m.kind, text: m.text ?? null, createdAt: date(m.createdAt) })),
    });
  }

  const count = await prisma.user.count();
  console.log(`Seeded ${s.society.name}: ${s.flats.length} flats, ${count} users, ${s.bills.length} bills, ${ballots.length} ballots.`);
  console.log(`Demo logins (OTP from OTP_DEV_CODE, default 123456): owner ${PERSONA_PHONES.owner}, tenant ${PERSONA_PHONES.tenant}, committee ${PERSONA_PHONES.committee}, guard ${PERSONA_PHONES.guard}`);
  console.log(`Nestora logins: ${Object.entries(NESTORA_PHONES).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  console.log(testers.length ? `Testers (own numbers, same OTP): ${testers.map((t) => `${t.name} ${t.flatLabel}`).join(', ')}` : 'No testers (SEED_TESTERS is empty).');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
