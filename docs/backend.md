# Backend (apps/api)

NestJS 11 + Prisma 7 + PostgreSQL 18, with Socket.IO for live events. It implements every service the mobile app uses (the interfaces in `libs/client/data-access/src/lib/api/apis.ts`), so the app talks to it through `provideHttpApis()` with no screen changes.

## Run it

```bash
nvm use                                  # Node 24
scripts/local-postgres.sh start          # private Postgres 18 on :5433 (no sudo); or: docker compose up -d
cp apps/api/.env.example apps/api/.env   # first time only; set real secrets
npx nx run api:prisma-deploy             # apply migrations
npx nx run api:db-seed                   # load the demo society
npx nx serve api                         # http://localhost:3000/api/v1 · Swagger at http://localhost:3000/api/docs
npx nx serve mobile                      # app on http://localhost:8100, using the API
```

| Task | Command |
|---|---|
| Reset the demo data | `npx nx run api:db-reset` |
| New migration after editing `schema.prisma` | `npx nx run api:prisma-migrate` |
| Browse the data | `npx nx run api:prisma-studio` |
| Stop the private Postgres | `scripts/local-postgres.sh stop` |

**Demo logins:** owner `9876500001`, tenant `9876500002`, committee `9876500003`, guard `9876500004`. The OTP is always `123456` (`OTP_DEV_CODE`, which only works outside production). The login screen's demo account buttons fill these in.

**On a phone:** run `npx nx run mobile:apk`, install the APK, then on the login screen go to **Server → Change** and enter `http://<laptop Wi-Fi IP>:3000`. The phone and laptop must be on the same Wi-Fi.

**Offline demo build (no server):** `npx nx run mobile:apk-offline` or `npx nx serve mobile --configuration=mock`.

## Structure

```
apps/api/
  prisma/schema.prisma          all models (snake_case tables, UUIDv7 ids, timestamptz)
  prisma/migrations/            init migration + hand-written audit triggers
  prisma/seed.ts                demo society from @rm/shared/demo-data
  src/config/                   .env loading + zod validation (refuses unsafe prod config)
  src/core/                     Prisma (tx with audit actor), auth guard, errors, realtime, push, lookups
  src/modules/<feature>/        one module per area (controller + service + DTOs)
```

Business rules come from `@rm/shared/util`, the same code the app uses:
- `canVote` and `validateSelection` (who may vote, and on what)
- `nextVisitorStatus` (visitor approval flow)
- `lateFeeFor` and `billStatusFor` (late fees and bill status)

## Security and audit
- **Login:** phone OTP, hashed, valid for 5 minutes, 5 attempts per code and 5 codes per 10 minutes. The endpoints are also rate-limited.
- **Tokens:** a 15-minute JWT access token and a 30-day refresh token that **rotates on every use**. Reusing an old refresh token revokes that whole login.
- **Access control:** a global guard requires a token on every route except those marked `@Public()`. Role checks use `@Roles(...)`. Every query is scoped to the user's society.
- **Validation:** `class-validator` DTOs with whitelisting. Errors come back as `{ statusCode, message, code? }` and never include internals.
- **Audit:** Postgres triggers write every change to billing, payments, votes, users, flat members and registrations into `audit_logs`. Each entry has the old and new values, the changed fields, the user, the request ID and the IP.
  - `audit_logs` can't be updated or deleted.
  - Bills, payments, billing rules, expenses and ballots can't be deleted. Payments are reversed and expenses voided instead.
- **Payments:**
  - An online payment becomes CAPTURED only through the **signature-verified webhook** handler.
  - With no Razorpay keys, a dev gateway signs its own webhook, so that same verification path is still used.
  - A partial unique index allows only one captured payment per bill.
- **Votes:** the unique `(poll_id, flat_lock)` constraint enforces one vote per flat. Live results are aggregated totals only, sent at most once a second, and respect the poll's result-visibility setting.
- **Uploads:** signed, expiring PUT URLs with a MIME allow-list and a size cap. Files are served by unguessable keys.

## API (all under `/api/v1`; full list in Swagger)

| Area | Endpoints |
|---|---|
| Auth | `POST /auth/otp/request` · `POST /auth/otp/verify` · `POST /auth/refresh` · `POST /auth/logout` · `GET /auth/me` · `POST /devices` |
| Society | `GET /society/wings` · `GET /society/flats` · `GET /flats/me` · `POST /flats/me/members` · `DELETE /flats/me/members/:id` |
| Notices | `GET /notices` · `GET /notices/unread-count` · `GET /notices/:id` · `POST /notices/:id/read` · `POST /notices/:id/ack` · `POST /notices` (committee) |
| Visitors | `GET /visitors` · `GET /visitors/pending` · `POST /visitors` (guard) · `POST /visitors/:id/decision` · `POST /visitors/:id/check-in`/`check-out` · `GET/POST/DELETE /pre-approvals` · `POST /pre-approvals/verify` · `POST /pre-approvals/:id/admit` · `GET /daily-help` · `POST /daily-help/:id/movements` |
| Billing | `GET /bills` · `GET /bills/summary` · `GET /bills/:id` · `POST /payments/orders` · `POST /payments/:id/dev-confirm` · `POST /payments/webhook` · `GET /payments` · `GET /payments/:id/receipt.pdf` · committee: `POST /payments/manual` · `POST /payments/:id/reverse` · `GET/PUT /billing/rule` · `POST /billing/generate` · `GET/POST /expenses` · `POST /expenses/:id/void` |
| Polls | `GET /polls` · `GET /polls/:id` · `POST /polls/:id/votes` · `POST /polls` (committee) |
| Directory | `GET /directory/residents` · `GET /directory/contacts` · `GET /services` · `PUT /services/:id/rating` · `GET /emergency-contacts` · `PATCH /me/privacy` |
| Complaints | `GET /complaints` · `GET /complaints/:id` · `POST /complaints` · `POST /complaints/:id/rating` · `GET /staff` · committee: `POST /complaints/:id/assign` · `PATCH /complaints/:id/status` |
| SOS | `POST /sos` · `GET /sos/active` · `POST /sos/:id/ack` |
| Committee | `GET /committee/stats` · `GET /registrations` · `POST /registrations/:id/decision` (approval creates the account) · `GET /committee/defaulters` · `POST /committee/reminders` |
| Chat | `GET /conversations` · `GET /conversations/unread-count` · `POST /conversations/direct` · `GET /conversations/:id/messages?before=` · `POST /conversations/:id/messages` · `POST /conversations/:id/read` · `PUT /blocks/:userId` · `POST /reports/:userId` |
| Files | `POST /uploads/sign` · `PUT /uploads/:key` (signed) · `GET /files/:key` |
| Dev | `/dev/*`, only when `DEV_TOOLS=true` |

**Realtime (Socket.IO at `/socket.io`):**
- Connect with `{ auth: { token } }`.
- The server pushes `RealtimeEvent`s on the `event` channel to rooms for the user, flat, society, guards, committee and individual polls.
- Clients send `poll.join`/`poll.leave` and `chat.typing`.

**Scheduled jobs:**
- Bills are generated on the 1st of each month at 00:10 IST.
- Scheduled notices are published every minute.
- A visitor whose approval has timed out moves to NO_RESPONSE within 5 seconds.

## Dev tools (`DEV_TOOLS=true`, never in production)
The app's **Demo controls** call `/dev/*`. Simulated neighbours also keep a single-device demo lively:
- **Visitors:** residents of other flats approve, or tell the guard to leave deliveries at the gate. Wing C never answers, so you can show "Call resident".
- **SOS:** a guard acknowledges resident alerts after about 9 seconds.
- **Complaints:** the committee assigns new tickets, then staff start work.
- **Chat:** online neighbours read your messages and reply.
- **Polls:** other flats vote while a poll is open on screen.

The demo personas' own flats are never answered automatically; a real person has to act.

## Before production
- Set `NODE_ENV=production` and `DEV_TOOLS=false`, remove `OTP_DEV_CODE`, and set strong secrets and the real `CORS_ORIGINS`.
- Serve over HTTPS. In `apps/mobile/capacitor.config.ts`, set `server.cleartext` and `android.allowMixedContent` to false.
- Plug in an SMS provider in `AuthService.requestOtp` (it logs the code today).
- Add FCM in `PushService` (pushes are logged today) and register devices from the app with `@capacitor/push-notifications`.
- Add Razorpay keys, point the dashboard webhook at `/api/v1/payments/webhook`, and add Razorpay Checkout to the app's payment screen.
- Move uploads to S3 (presigned PUT/GET in `FilesService`).
