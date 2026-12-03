import "server-only";
import { z } from "zod";
import type pg from "pg";
import {
  AppError,
  uuid,
  type Identity,
} from "../../../packages/contracts/src/index.ts";
import {
  operatorAllow,
  operatorAllowed,
} from "../../../packages/contracts/src/hosting.ts";
import { appConfig, mode } from "./config.ts";
import { authClient, verifyIdentity } from "./auth.ts";
import { database } from "./services.ts";
import { cookie, failure, readBody, respond, setCookie } from "./http.ts";
import { requireMutation } from "./csrf.ts";

// The hosted admin's API, /api/v1/admin/* (design:
// docs/superpowers/specs/2026-12-03-hosted-admin-design.md). Local and hosted
// modes only. A caller who is not a platform operator gets the same 404 as an
// unknown address, whatever went wrong: signed out (401 only, so the page can
// refresh the session), not on JOMCALL_OPERATOR_ALLOW, not in
// app.platform_operator, or a malformed setting (fails closed).
//
// The database checks the operator again in every admin function
// (app_private.require_operator), including the second factor and the
// 12-hour sign-in age. The web never reads a call's content: the functions
// do not return it.

type Access = { identity: Identity; aal: string | null; reauth: boolean };

const NOT_FOUND = () => new AppError("NOT_FOUND", 404);
// Raised by app_private.require_operator and the admin functions.
const dbErrors: Record<string, number> = {
  OPERATOR_REQUIRED: 404,
  OPERATOR_MFA_REQUIRED: 403,
  OPERATOR_REAUTH: 401,
  NOT_FOUND: 404,
  INVALID_RANGE: 422,
  INVALID_SEARCH: 422,
  INVALID_NUMBER: 422,
  INVALID_LABEL: 422,
  INVALID_REASON: 422,
  INVALID_INPUT: 422,
};

export async function adminAccess(request: Request): Promise<Access> {
  if (mode() === "mock") throw NOT_FOUND();
  let allow: Set<string> | null;
  try {
    allow = operatorAllow();
  } catch {
    console.error("OPERATOR_ALLOW_INVALID");
    throw NOT_FOUND();
  }
  if (!allow) throw NOT_FOUND();
  const identity = await verifyIdentity(request);
  if (!operatorAllowed(allow, identity.confirmedEmail)) throw NOT_FOUND();
  const status = await database().withIdentity(
    identity,
    async (tx) =>
      (await tx.query("select app_private.operator_status() as s")).rows[0]
        .s as { operator: boolean; aal?: string; reauth?: boolean },
  );
  if (!status.operator) throw NOT_FOUND();
  return {
    identity,
    aal: status.aal ?? null,
    reauth: Boolean(status.reauth),
  };
}

// A Supabase client acting as the signed-in operator, for the factor calls.
async function operatorClient(request: Request) {
  const names = appConfig().cookies;
  const auth = authClient();
  const session = await auth.auth.setSession({
    access_token: cookie(request, names.access),
    refresh_token: cookie(request, names.refresh),
  });
  if (session.error) throw new AppError("UNAUTHORIZED", 401);
  return auth;
}

async function factorState(request: Request) {
  const auth = await operatorClient(request);
  const listed = await auth.auth.mfa.listFactors();
  if (listed.error) throw new AppError("AUTH_UNAVAILABLE", 503);
  const totp = listed.data.all.filter((f) => f.factor_type === "totp");
  return {
    auth,
    verified: totp.find((f) => f.status === "verified") ?? null,
    unverified: totp.filter((f) => f.status !== "verified"),
  };
}

function dbFailure(e: unknown) {
  const message = e instanceof Error ? e.message : "";
  const code = (e as { code?: string })?.code ?? "";
  if (message in dbErrors && code === "P0001")
    return new AppError(message, dbErrors[message]);
  return e;
}

async function read<T>(
  identity: Identity,
  run: (tx: pg.PoolClient) => Promise<T>,
): Promise<T> {
  try {
    return await database().withIdentity(identity, run);
  } catch (e) {
    throw dbFailure(e);
  }
}

const one = (tx: pg.PoolClient, sql: string, values: unknown[] = []) =>
  tx.query(sql, values).then((r) => r.rows[0].v);

export async function dispatchAdmin(request: Request): Promise<Response> {
  try {
    const method = request.method;
    const url = new URL(request.url);
    const path = url.pathname.slice("/api/v1/admin".length) || "/";
    const mutation = !["GET", "HEAD"].includes(method);
    if (mutation) requireMutation(request);
    const access = await adminAccess(request);
    const { identity } = access;

    if (path === "/status" && method === "GET") {
      const factors = await factorState(request);
      return respond({
        email: identity.confirmedEmail,
        aal: access.aal,
        reauth: access.reauth,
        factor: factors.verified ? "verified" : "none",
      });
    }
    // Set up an authenticator app: a fresh secret each time; an unfinished
    // earlier attempt is removed first. Refused once a factor is verified
    // (removing one is a Supabase dashboard step, not a web action).
    if (path === "/mfa/enroll" && method === "POST") {
      z.object({}).strict().parse(await readBody(request, 1024));
      const factors = await factorState(request);
      if (factors.verified) throw new AppError("FACTOR_EXISTS", 409);
      for (const f of factors.unverified)
        await factors.auth.auth.mfa.unenroll({ factorId: f.id });
      const enrolled = await factors.auth.auth.mfa.enroll({
        factorType: "totp",
        friendlyName: "JomCall admin",
      });
      if (enrolled.error || enrolled.data.type !== "totp")
        throw new AppError("FACTOR_FAILED", 503);
      return respond({
        factorId: enrolled.data.id,
        qrCode: enrolled.data.totp.qr_code,
        secret: enrolled.data.totp.secret,
      });
    }
    // A six-digit code from the app: raises the session to aal2 and sets the
    // new tokens. The factor is the verified one, or the one just enrolled.
    if (path === "/mfa/verify" && method === "POST") {
      const value = z
        .object({
          code: z.string().regex(/^[0-9]{6}$/),
          factorId: uuid.optional(),
        })
        .strict()
        .parse(await readBody(request, 1024));
      const factors = await factorState(request);
      const factor =
        factors.verified ??
        factors.unverified.find((f) => f.id === value.factorId);
      if (!factor) throw new AppError("NO_FACTOR", 409);
      const verified = await factors.auth.auth.mfa.challengeAndVerify({
        factorId: factor.id,
        code: value.code,
      });
      if (verified.error || !verified.data?.access_token)
        throw new AppError("INVALID_CODE", 422);
      const response = respond({ aal: "aal2" });
      const names = appConfig().cookies;
      setCookie(
        response,
        names.access,
        verified.data.access_token,
        verified.data.expires_in,
      );
      setCookie(response, names.refresh, verified.data.refresh_token, 604800);
      return response;
    }

    // One caller's full number (owner, Q4): a POST naming a refused call, so
    // the number is never in a URL; the database audits each reveal and the
    // second factor is checked there like every admin read. Not cached.
    if (path === "/signals/unmask" && method === "POST") {
      const value = z
        .object({ ref: uuid })
        .strict()
        .parse(await readBody(request, 1024));
      const response = respond(
        await read(identity, (tx) =>
          one(tx, "select app_private.admin_unmask_caller($1) v", [value.ref]),
        ),
      );
      response.headers.set("Cache-Control", "no-store");
      return response;
    }

    // Write actions (owner, Q2). Each is one database call that checks the
    // operator again and writes both audits; a refusal comes back as data.
    const write = /^\/tenants\/([^/]+)\/(number|calls)$/.exec(path);
    if (write && method === "POST") {
      const org = uuid.parse(write[1]);
      const body = await readBody(request, 2048);
      if (write[2] === "number") {
        const value = z
          .object({ e164: z.string().max(20), label: z.string().max(200) })
          .strict()
          .parse(body);
        return respond(
          await read(identity, (tx) =>
            one(tx, "select app_private.admin_assign_number($1,$2,$3) v", [org, value.e164, value.label]),
          ),
        );
      }
      const value = z
        .object({ paused: z.boolean(), reason: z.string().max(400).optional() })
        .strict()
        .parse(body);
      return respond(
        await read(identity, (tx) =>
          one(tx, "select app_private.admin_set_calls_paused($1,$2,$3) v", [org, value.paused, value.reason ?? ""]),
        ),
      );
    }

    if (method !== "GET") throw new AppError("METHOD_NOT_ALLOWED", 405);
    const days = (fallback: number) => {
      const raw = url.searchParams.get("days");
      return raw === null ? fallback : z.coerce.number().int().parse(raw);
    };
    if (path === "/overview")
      return respond(
        await read(identity, (tx) =>
          one(tx, "select app_private.admin_overview() v"),
        ),
      );
    if (path === "/tenants")
      return respond(
        await read(identity, (tx) =>
          one(tx, "select app_private.admin_tenants($1,$2) v", [
            z.string().max(100).parse(url.searchParams.get("q") ?? ""),
            100,
          ]),
        ),
      );
    const tenant = /^\/tenants\/([^/]+)$/.exec(path);
    if (tenant)
      return respond(
        await read(identity, (tx) =>
          one(tx, "select app_private.admin_tenant($1) v", [
            uuid.parse(tenant[1]),
          ]),
        ),
      );
    if (path === "/numbers")
      return respond(
        await read(identity, (tx) =>
          one(tx, "select app_private.admin_numbers() v"),
        ),
      );
    if (path === "/signals")
      return respond(
        await read(identity, (tx) =>
          one(tx, "select app_private.admin_signals($1) v", [days(7)]),
        ),
      );
    if (path === "/usage")
      return respond(
        await read(identity, (tx) =>
          one(tx, "select app_private.admin_usage($1) v", [days(30)]),
        ),
      );
    if (path === "/audit") {
      const before = url.searchParams.get("before");
      return respond(
        await read(identity, (tx) =>
          one(tx, "select app_private.admin_audit($1,$2) v", [
            before === null ? null : z.iso.datetime().parse(before),
            50,
          ]),
        ),
      );
    }
    throw NOT_FOUND();
  } catch (e) {
    // Signed out answers 401 so the page can refresh the session and retry;
    // anything else a stranger could probe answers 404.
    return failure(e);
  }
}
