# Hosted admin: design

Date: 2026-12-02 (file named for the build day, 2026-12-03). Status: draft, waiting for the owner's answers in section 9.
Backlog group H. Mock screen today: `web/components/product/platform.tsx` (`/admin`, preview only, `notFound()` on hosted).

## 1. Goal

One page, `/admin`, on the hosted site, for the people who run JomCall (today the owner, later an operator or two). It replaces the parts of the RUNBOOK and the operator CLIs that are read-mostly or routine:

- **Tenants:** every organization with plan, plan period state, wallet balance and state, phone numbers, open number request, calls paused or not, created date, member count.
- **Number pool and assignment:** numbers on the shared trunk, which workspace holds each, open number requests, and "assign this bought number to this workspace" (today `npm run phone:assign`).
- **Abuse signals:** refused calls by reason over the last 24 hours and 7 days (`CALLER_LIMIT`, `LINES_BUSY`, `CALLS_SUSPENDED`, `NO_PHONE_ENTITLEMENT`, `WALLET_UNFUNDED`, `WALLET_EXHAUSTED`, `BILLING_CHECK_FAILED`, `AGENT_UNPUBLISHED`, `DISCLOSURE_REQUIRED`), callers that hit `CALLER_LIMIT` (masked number), calls that ended `usage_state='pending'`.
- **Platform usage:** calls, answered minutes, WhatsApp windows, top-ups credited, plan fees charged, per day and per workspace, last 30 days.

Out of scope (owner decision 2026-12-02): an error tracker; moving the web to Cloudflare Workers. Also out: buying numbers from Twilio (stays the operator-run `phone-provision` command, which holds the Twilio key; the web never calls Twilio), refunds through the payment provider (stays `billing:admin refund`).

## 2. Hard rules

1. **No call content.** The admin never reads `app.call_turn`, `app.call_proposal`, `app.call_summary`, conversation messages, contact names, notes or transcripts. Caller numbers are shown masked (`+60 12-*** **67`). The admin's database functions do not select those tables at all, and a guard test fails if any admin function's body names them.
2. **Fail closed.** Being an operator needs two independent things, both checked on every request: the signed-in user's id is in `app.platform_operator` (active row) **and** the user's confirmed email is in the hosted web setting `JOMCALL_OPERATOR_ALLOW`. Missing, empty or malformed setting means no operator at all (the page answers 404, as today). Parser style follows `packages/contracts/src/hosting.ts`: `operatorAllow(env)` returns `null` when unset, throws `OPERATOR_ALLOW_INVALID: JOMCALL_OPERATOR_ALLOW` on a malformed entry.
3. **Invisible to others.** A non-operator gets the same 404 as an unknown address, from the page and from `/api/v1/admin/*`. Nothing in the app links to `/admin`; `robots.txt` already disallows it.
4. **Every operator action is audited**, reads included for the sensitive ones (see 5).
5. **No new login role, no new key.** The web keeps `jomcall_app`. Cross-tenant reads and the few writes go through `security definer` functions in `app_private`, owned by a new nologin role `jomcall_platform`, executable by `jomcall_app`, each starting with `app_private.require_operator()` (raises `OPERATOR_REQUIRED` unless the session user has an active `platform_operator` row and `app_private.session_active()`).

## 3. Who is an operator, and how they sign in

- **Table** `app.platform_operator(user_id uuid primary key references auth.users, email text, added_at, added_by text, removed_at)`, row-level security on, no grants to any app role (read only through the definer functions). Rows are added and removed by the owner with a CLI (`npm run admin:operator -- add|remove <email> --operator "<name>"`, same hosted target and typed confirmation as `phone:assign`), never from the web, so a stolen web session cannot make another operator.
- **Sign-in** is the normal JomCall sign-in (Supabase email and password, confirmed email, same `__Host-` cookies). An operator may or may not also be a workspace member; the admin does not use the workspace header.
- **Second factor (owner, Q1, 2026-12-02): required.** `/admin` needs an authenticator-app code (Supabase TOTP). Every admin request checks the session's `aal` is `aal2`, in the JWT on the web and in `auth.sessions.aal` in `require_operator()`. An operator without a factor sees an enrol screen (QR code, then a code to confirm); one with a factor but an `aal1` session sees a code prompt. Customers are unaffected: the workspace app never asks for a code. Owner steps: switch on TOTP in the Supabase dashboard (Auth, MFA), then enrol once; both go in the pull request and the RUNBOOK. Locally `supabase/config.toml` sets `[auth.mfa.totp] enroll_enabled = true, verify_enabled = true`.
- **Session length:** admin requests are refused when the Supabase session was created more than 12 hours ago (`OPERATOR_REAUTH`), so a forgotten laptop does not stay an operator for weeks. The JWT's `iat` resets on every refresh, so the age is read from `auth.sessions.created_at` through a narrow `security definer` function run as the migration login, the same way `app_private.auth_session_owned` reads `auth.sessions` on hosted Supabase (migration `20261114220000_hosted_auth_reads.sql`). `auth.sessions.aal` is read the same way if Q1 requires a second factor.

## 4. Data path

- Web: `web/app/admin/page.tsx` stays `notFound()` unless `mode()==="hosted"` or `"local"` **and** the server confirms the caller is an operator (`adminAccess(identity)`); in mock mode it keeps the sample screen. Local mode gets the real admin too, so it can be tested.
- API: new commands under `/admin/*` in `packages/contracts/src/core.ts` (`adminOverview`, `adminTenants`, `adminTenant`, `adminNumbers`, `adminAssignNumber`, `adminPauseCalls`, `adminResumeCalls`, `adminSignals`, `adminUsage`, `adminAudit`). `/admin` leaves the `disabled` regex in `web/lib/server/api.ts`; dispatch runs `db.withOperator(identity, …)`, a new transaction helper that sets `app.user_id`/`app.session_id` like `withIdentity` and then calls `app_private.require_operator()`. Mutations keep CSRF and idempotency keys (`app.command_receipt`, whose `org_id` is already nullable). Admin commands live in their own file (`packages/contracts/src/admin.ts`) spread into `commands`, and only `admin` leaves the `disabled` regex, so parallel branches editing `core.ts` or the regex conflict as little as possible.
- Domain: `packages/domain/src/admin/` holds the routes and SQL. The number assignment reuses the checks of `scripts/hosted/phone-assign-core.ts` (moved into the domain package so the CLI and the web share one implementation, as `plan-admin.ts` mirrors `choose_plan`).

## 5. Audit

- New table `app.platform_audit(id, at, operator_user_id, operator_email, action, org_id null, target_type, target_id, metadata jsonb)`, append only (no update or delete grant, a trigger refuses both). Written inside the same transaction as the action, by the definer functions.
- Actions: `admin.number.assigned`, `admin.calls.paused`, `admin.calls.resumed`, `admin.tenant.viewed` (opening one workspace's detail), `admin.signals.caller_unmasked` (only if Q4 allows unmasking), `operator.added` and `operator.removed` (from the CLI).
- A write that touches a workspace also writes `app.audit_log` for that workspace (as the CLIs do today: `actor_id` null, `metadata.operator`), so the workspace's own audit list shows it.
- The admin page has an Audit tab listing `platform_audit`, newest first.

## 6. Screens

Mobile first (390 px), the same shell and tokens as the app. Tabs: Overview, Workspaces, Numbers, Signals, Usage, Audit. Amounts in RM from integer sen, times in Asia/Kuala_Lumpur. Language: see Q3.

- **Overview:** counts (workspaces, on a paid plan, calls today, refused today, open number requests, pending bills), each linking to its tab.
- **Workspaces:** search by name or id; list with plan, wallet state, numbers, calls paused. Detail: plan and period, wallet balance and the last 10 ledger entries (kind, amount, reason; no payment provider ids), numbers, number request, member count and owner email(s), refusals last 7 days, and Pause calls / Resume calls (sets `app.organization.calls_suspended_at`, which `agent_call` already honours with `CALLS_SUSPENDED`).
- **Numbers:** every `app.phone_number` (e164, workspace, active), open requests oldest first with the area wish and waiting time; "Assign number" form (workspace, number in E.164, label) with the same refusals as the CLI (`PLAN_REQUIRED`, `NUMBER_LIMIT`, `NUMBER_IN_USE`, `NO_LOCATION`, `NO_AGENT`).
- **Signals:** refusals by reason and by workspace (24 h / 7 d), callers over the hourly limit (masked), lines-busy count against `JOMCALL_MAX_CONCURRENT_CALLS`, pending and failed bills, billing notices failed to send.
- **Usage:** per day, last 30 days: calls answered, voice minutes billed, WhatsApp windows, plan fees, top-ups credited (RM); top 10 workspaces by minutes.

## 7. Migrations

`20261203170000_platform_admin.sql`: role `jomcall_platform`, `app.platform_operator`, `app.platform_audit` with its trigger, `app_private.require_operator()`, the read functions, `admin_set_calls_paused`, `admin_assign_number`. `scripts/hosted/migrate.ts` expects at least 10 `jomcall_%` roles; the new role makes 12. Deploy order: migration on the hosted database before the pull request merges; add the owner's operator row with the CLI; set `JOMCALL_OPERATOR_ALLOW` in Vercel's staging environment; redeploy.

## 8. Delivery

Two pull requests, so the first migration is read only:

- **H1, read only:** operator table and CLI, `require_operator`, platform audit, Overview, Workspaces (list and detail), Numbers (list and open requests), Signals, Usage, Audit. Migration `20261203170000_platform_admin.sql`.
- **H2, writes (owner, Q2, 2026-12-02):** assign a bought number to a workspace, pause and resume a workspace's calls. Wallet adjustment and setting a plan are left out for now (they stay `billing:admin` and owner SQL). Migration `20261203170100_platform_admin_writes.sql`.

## 9. Risks

- A definer function that leaks across tenants. Every one starts with `require_operator()`; a test calls each as a normal owner and expects `OPERATOR_REQUIRED`.
- The owner's account becomes more valuable to steal (it can now pause any workspace's calls and assign numbers). Q1 is about this.
- Caller numbers in Signals are personal data; masked by default.
- The free database: the read functions aggregate `app.call` over 7 to 30 days; indexes on `(started_at)` and `(org_id, started_at)` are checked before adding new ones.

## 10. Questions for the owner (asked one at a time)

- Q1: second factor for operators. Fact checked 2026-12-02: TOTP MFA is off in `supabase/config.toml` (`[auth.mfa.totp] enroll_enabled = false`); Supabase offers TOTP on every plan, switched on in the dashboard; the session's `aal` is in the JWT and in `auth.sessions.aal`.
- Q2: which write actions go in the first version.
- Q3: English only for the admin, or English and BM.
- Q4: may an operator ever see a full caller number.

Answers and the build note go below once given.

- Q1 (2026-12-02): option (a), TOTP required for `/admin` only (section 3).
- Q2 (2026-12-02): assign a number and pause or resume calls, in a second pull request after the read-only one; no wallet adjustment or plan change for now (section 8).
- Q3 (2026-12-03): option (a), English only; every label lives in `web/components/admin/words.ts` so BM can be added later (section 6).
- Q4 (2026-12-03): option (b), an unmask button. Numbers stay masked; Signals shows "Show full number" on each caller over the hourly limit. One click reveals one number: `POST /api/v1/admin/signals/unmask {ref}` names the latest refused call (`ref`), never the number, so the number is never in a URL; `app_private.admin_unmask_caller(uuid)` checks the operator, the second factor and the sign-in age, accepts only calls refused for `CALLER_LIMIT`, and audits `admin.signals.caller_unmasked` with the call id and no number. The number stays in that row's memory until Hide or a reload, and the response is `no-store`.

Build note (2026-12-03, H2, branch `feat/hosted-admin-writes`): migration `20261203170100_platform_admin_writes.sql` adds `admin_assign_number(org, e164, label)` (the rules of `scripts/hosted/phone-assign-core.ts`, which stays for the command line; a test runs both and expects the same number row) and `admin_set_calls_paused(org, paused, reason)`. Refusals of the assign come back as data (`NUMBER_IN_USE`, `PLAN_REQUIRED`, `NUMBER_LIMIT`, `NO_LOCATION`, `NO_AGENT`) so the page can name the rule. Deviation: the workspace's audit row names the operator as "JomCall operations" instead of the operator's name, so a customer never sees who on the team acted; the operator is in the platform audit. The pause reason is required (2 to 200 characters) and kept only in the platform audit. Both actions ask once more on the page before they run.
