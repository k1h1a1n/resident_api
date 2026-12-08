# Nestora API

The backend for the Nestora resident app (`../resident-app`). It is a NestJS 11 + Prisma 7 + PostgreSQL 18 service with Socket.IO for live updates. It started as a copy of the API in the Resident Management monorepo and now lives here on its own. For the full module tour, see [docs/backend.md](docs/backend.md).

## First-time setup

```bash
cd api
nvm use                 # Node 24 (.nvmrc)
npm install
cp .env.example .env    # then replace every secret: openssl rand -hex 32
npm run db:local        # PostgreSQL 18 on port 5434, data in ~/.local/share/nestora/pg18
npm run setup           # migrate + seed
npm run dev             # http://localhost:3000/api/v1 · docs at /api/docs
```

If your user is in the `docker` group, `npm run db:up` starts the same database in Docker instead of `db:local`. Stop the local database with `npm run db:stop`.

## Before each demo

```bash
npm run db:reset        # wipe, migrate and reseed: fresh bills, today's visitors, guest codes
npm run dev
```

The seed's dates are relative to the day you run it, so reseed on the day of a demo. Any session still open in the app becomes invalid after a reset, so sign in again.

Run only one API on port 3000. Stop the Resident Management API (`apps/api`) before you start this one.

## Deploying to AWS

To run the API and its PostgreSQL database on EC2 with Docker, see [deploy/README.md](deploy/README.md). After the one-time setup, `./deploy.sh` on the server pulls, builds, migrates and restarts.

## Using it from a phone

The phone and the laptop must be on the same Wi-Fi.

1. Find the laptop's address with `hostname -I`. The first entry is usually the Wi-Fi address, for example `192.168.0.213`.
2. On the phone, open `http://<address>:3000/api/v1/health` in Chrome. It should show `{"status":"ok","db":"up"}`.
3. If the page doesn't load, open the port on the laptop's firewall with `sudo ufw allow 3000/tcp`.
4. In the app's sign-in screen, the **Server** row shows the address in use. Tap **Change** if the laptop's address has changed, then **Test**.

The app's default address is baked in at build time from `resident-app/.env` (`EXPO_PUBLIC_API_ORIGIN`). If you change it on the phone, the new address is saved on that phone.

## Demo accounts

Every account uses OTP **123456** (`OTP_DEV_CODE`). Sign in with any of these numbers:

| Account | Phone | Role on the server |
|---|---|---|
| Rohan Sharma, owner A-101 | +91 98765 00001 | Resident (owner) |
| Priya Nair, tenant B-203 | +91 98765 00002 | Resident (tenant) |
| Anil Deshpande, Secretary, A-304 | +91 98765 00003 | Committee + resident |
| Ramesh Yadav, guard (Main Gate) | +91 98765 00004 | Guard |
| Aarav Sharma, teen, A-101 | +91 98765 00041 | Resident (family) |
| Rhea Sharma, Gen Z, A-101 | +91 98765 00042 | Resident (family) |
| Meena Sharma, senior, A-101 | +91 98765 00043 | Resident (family) |
| Siya Sharma, child, A-101 | +91 98765 00044 | Resident (family) |
| Anita Desai, Accounts | +91 98765 00051 | Committee |
| Suresh Nair, Facility Manager | +91 98765 00052 | Committee |
| Platform Admin | +91 98765 00053 | Super admin + committee |
| Kavya Rao, Wealth Advisor | +91 98765 00054 | Staff |

The sample-account buttons on the app's sign-in screen do this for you.

### Testers with their own numbers

Real people can join the demo society with their own phone numbers and the same OTP. The numbers aren't stored in this repository, which is public. List them in `.env` (on the server, `deploy/.env`):

```
SEED_TESTERS=Name:+919800000001,Other Name:9800000002
```

The next seed (`npm run db:seed`, or `./deploy.sh seed` on the server) makes each tester the owner of their own flat, in the order listed: A-103, A-202, A-203, A-301, A-302, A-401, A-402.
- Their numbers are hidden in the directory.
- Their flats start with no votes cast.
- The flats' earlier payments show the tester as the payer.

A number can be written with or without `+91` or spaces.

### Simulated neighbours

With `SIMULATE_NEIGHBOURS=true`, seeded residents act on their own:
- they vote in a poll while someone has it open
- they reply in chat
- they answer visitors at the gate
- complaints and SOS alerts move along

This keeps a one-person demo lively, but with several real testers it looks like a bug, so it's off by default. While the API runs, the **Simulated neighbours** switch in the app's Demo Controls (tap your photo on Home) turns it on or off for everyone on that server. After a restart, the setting in `.env` applies again.

## Checks

```bash
npm run typecheck
npm run build           # dist/, path aliases rewritten by the Nest CLI
npm run shared:check    # src/shared matches the app's src/shared
npm run smoke           # end-to-end against a running API (changes data: run db:reset after)
```

`npm run smoke` covers these flows:

- health, OTP sign-in, `/auth/me` and refresh-token rotation
- the dues ledger for the committee, and a 403 for an owner
- recording a cheque for an overdue flat, with a 409 on a repeat
- an owner paying through the dev gateway, then downloading the receipt PDF
- billing rule and bill cycles
- sign-in for every demo account
- a live notice over Socket.IO, and `auth_error` for a bad token

To run it against another address: `API_ORIGIN=http://192.168.0.213:3000 npm run smoke`.

## Shared code

`src/shared` (domain types, business rules and demo data) is generated from `../resident-app/src/shared`. Edit the app's copy, then run `npm run shared:sync`. `npm run dev` and `npm run build` refuse to start while the two copies differ.

## Endpoints added for Nestora

The copied API had no endpoints for these features, so they were added here:

| Endpoint | Who | What it does |
|---|---|---|
| `GET /committee/ledger` | Committee | Every flat's dues: outstanding amount, unpaid and overdue bills, and status |
| `POST /payments/offline` | Committee | Records cash or a cheque that clears all of a flat's unpaid bills, in one transaction |
| `GET /billing/cycles` | Committee | Billed, paid and collected totals for each month |
| `GET /committee/flats` | Committee | Every flat with its owners, tenants and family, and who can sign in |
| `POST /committee/flats/:flatId/people` | Committee | Adds an owner, tenant or family member; with `appAccess`, creates their login (their number + OTP) |
| `PUT /committee/people/:id` | Committee | Edits a person, moves them to another flat, or gives or removes app access |
| `DELETE /committee/people/:id` | Committee | Moves a person out. The records are kept, and their sessions end. |
| `PATCH /committee/flats/:flatId` | Committee | Changes a flat's carpet area or occupancy |

Payments now include `reversed` and `reversalReason`.

A flat's occupancy follows its people:
- Rented while a tenant is listed.
- Owner-occupied while anyone else listed can sign in.
- Vacant otherwise.

Committee members can't move themselves out or remove their own access. Neither can they do that to someone who is also on the committee or staff: that person's role has to change first.

`OTP_REQUESTS_PER_MIN` raises the OTP rate limit so you can switch demo accounts quickly. While `OTP_DEV_CODE` is set, the per-phone resend wait is skipped.

## Not set up

- **Razorpay.** With no keys set, payments go through the dev gateway: the app confirms the payment straight away.
- **Push notifications.** The server only logs them.
