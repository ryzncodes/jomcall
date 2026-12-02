import "server-only";
import {
  createClient,
  isAuthRetryableFetchError,
  type Session,
} from "@supabase/supabase-js";
import { z } from "zod";
import {
  AppError,
  type Identity,
} from "../../../packages/contracts/src/index.ts";
import {
  signupAllow,
  signupAllowed,
  turnstileSettings,
} from "../../../packages/contracts/src/hosting.ts";
import { verifyTurnstile } from "../../../packages/contracts/src/turnstile.ts";
import { appConfig } from "./config.ts";
import { database } from "./services.ts";
import { cookie, setCookie, respond, failure, readBody } from "./http.ts";
import { issueCsrf, requireMutation } from "./csrf.ts";
const names = () => appConfig().cookies;
export function authClient() {
  const c = appConfig();
  return createClient(c.url, c.anon, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}
function checkAuthService(error: unknown) {
  if (
    isAuthRetryableFetchError(error) ||
    (error as { status?: number })?.status! >= 500
  )
    throw new AppError("AUTH_UNAVAILABLE", 503);
}
export async function verifyIdentity(request: Request): Promise<Identity> {
  const jwt = cookie(request, names().access);
  if (!jwt) throw new AppError("UNAUTHORIZED", 401);
  const auth = authClient();
  const claims = await auth.auth.getClaims(jwt);
  checkAuthService(claims.error);
  if (claims.error || !claims.data?.claims.session_id)
    throw new AppError("UNAUTHORIZED", 401);
  const user = await auth.auth.getUser(jwt);
  checkAuthService(user.error);
  if (
    user.error ||
    !user.data.user?.email_confirmed_at ||
    !user.data.user.email
  )
    throw new AppError("UNAUTHORIZED", 401);
  const identity = {
    userId: user.data.user.id,
    sessionId: String(claims.data.claims.session_id),
    confirmedEmail: user.data.user.email,
  };
  await database().withIdentity(identity, async () => true);
  return identity;
}
function sessionResponse(session: Session, next?: string) {
  const response = respond(
    next ? { authenticated: true, next } : { authenticated: true },
  );
  setCookie(response, names().access, session.access_token, session.expires_in);
  setCookie(response, names().refresh, session.refresh_token, 604800);
  return response;
}
const credentials = z
  .object({ email: z.email().max(254), password: z.string().min(8).max(128) })
  .strict();
// The one-time token in a confirmation or recovery link.
const linkHash = z.string().regex(/^[a-f0-9]{40,128}$/);
const rates = new Map<string, { count: number; until: number }>();
// The platform's proxy sets these headers; the first hop is the client.
function clientAddress(request: Request) {
  const forwarded =
    request.headers.get("x-real-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0] ??
    "";
  return forwarded.trim().slice(0, 64) || "unknown";
}
// Hosted mode with JOMCALL_SIGNUP_ALLOW set: the address must be on the list
// or hold a pending invitation. The refusal never says which, and never shows
// the list. A failed invitation lookup refuses too (fails closed).
async function requireSignupAllowed(email: string) {
  const allow = signupAllow();
  if (!allow || signupAllowed(allow, email)) return;
  let invited = false;
  try {
    invited = await database().signupInvited(email);
  } catch {
    console.error("SIGNUP_INVITE_CHECK_FAILED");
  }
  if (!invited) throw new AppError("SIGNUP_NOT_ALLOWED", 403);
}
// The public pages ask whether this browser is signed in. A signed-out
// visitor is the normal case there, so the answer is 200 with a null email,
// never a 401 the browser would log as an error on every public page. With no
// access cookie it answers at once, without asking the auth service. The app
// keeps reading `/api/v1/session`, which still answers 401 when signed out.
async function sessionProbe(request: Request) {
  if (!cookie(request, names().access)) return respond({ email: null });
  try {
    const identity = await verifyIdentity(request);
    return respond({ email: identity.confirmedEmail });
  } catch (e) {
    if (e instanceof AppError && e.status === 401)
      return respond({ email: null });
    throw e;
  }
}
export async function handleAuth(request: Request) {
  try {
    const { origin, hosted } = appConfig();
    const action = new URL(request.url).pathname.split("/").at(-1)!;
    const auth = authClient();
    if (action === "csrf" && request.method === "GET") return issueCsrf();
    if (action === "session" && request.method === "GET")
      return await sessionProbe(request);
    if (["confirm", "recovery"].includes(action) && request.method === "GET") {
      const url = new URL(request.url);
      if ([...url.searchParams.keys()].some((k) => !["token_hash"].includes(k)))
        throw new AppError("INVALID_CALLBACK", 422);
      const hash = linkHash.parse(url.searchParams.get("token_hash"));
      // Opening the emailed link spends nothing. A mail scanner, a link
      // preview or a browser's safety check may load it before the person
      // does, and the token works once; so this only sends the browser to a
      // page with a button, and the button's POST below does the work.
      return new Response(null, {
        status: 303,
        headers: {
          location: `${origin}/open-link?kind=${action}&token_hash=${hash}`,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      });
    }
    if (request.method !== "POST")
      throw new AppError("METHOD_NOT_ALLOWED", 405);
    requireMutation(request);
    let body = await readBody(request, 16384);
    if (
      ["login", "signup", "forgot-password", "confirm", "recovery"].includes(
        action,
      )
    ) {
      const now = Date.now();
      // Local mode keeps one bucket per action. On the internet that would let
      // one person lock everybody out, so hosted mode counts per client
      // address. The counters live in this process only (see the runbook).
      const bucket = hosted ? action + "|" + clientAddress(request) : action;
      if (rates.size > 5000)
        for (const [key, value] of rates)
          if (now > value.until) rates.delete(key);
      let rate = rates.get(bucket);
      if (!rate || now > rate.until) {
        rate = { count: 0, until: now + 60000 };
        rates.set(bucket, rate);
      }
      if (++rate.count > 10) throw new AppError("RATE_LIMITED", 429);
    }
    if (action === "confirm" || action === "recovery") {
      const value = z.object({ tokenHash: linkHash }).strict().parse(body);
      const result = await auth.auth.verifyOtp({
        token_hash: value.tokenHash,
        type: action === "confirm" ? "signup" : "recovery",
      });
      checkAuthService(result.error);
      if (result.error || !result.data.session)
        throw new AppError("INVALID_LINK", 401);
      return sessionResponse(
        result.data.session,
        action === "recovery" ? "/forgot-password?reset=1" : "/app",
      );
    }
    const turnstile =
      action === "signup" || action === "login" ? turnstileSettings() : null;
    if (turnstile) {
      // Hosted mode with both Turnstile keys set: the token must verify before
      // anything reaches the auth service. Without Turnstile the body schema
      // is unchanged and an extra field is still rejected.
      const { turnstileToken, ...rest } = (body ?? {}) as Record<
        string,
        unknown
      >;
      body = rest;
      try {
        await verifyTurnstile(turnstile, {
          token: turnstileToken,
          action,
          remoteip: clientAddress(request),
        });
      } catch {
        throw new AppError("VERIFICATION_FAILED", 403);
      }
    }
    if (action === "signup") {
      const value = credentials.parse(body);
      await requireSignupAllowed(value.email);
      const result = await auth.auth.signUp(value);
      checkAuthService(result.error);
      if (result.error) throw new AppError("SIGNUP_FAILED", 422);
      return respond({ confirmationRequired: true });
    }
    if (action === "login") {
      const result = await auth.auth.signInWithPassword(
        credentials.parse(body),
      );
      checkAuthService(result.error);
      if (result.error || !result.data.session)
        throw new AppError("INVALID_CREDENTIALS", 401);
      return sessionResponse(result.data.session);
    }
    if (action === "refresh") {
      z.object({}).strict().parse(body);
      const result = await auth.auth.refreshSession({
        refresh_token: cookie(request, names().refresh),
      });
      checkAuthService(result.error);
      if (result.error || !result.data.session)
        throw new AppError("UNAUTHORIZED", 401);
      return sessionResponse(result.data.session);
    }
    if (action === "forgot-password") {
      const value = z
        .object({ email: z.email().max(254) })
        .strict()
        .parse(body);
      const result = await auth.auth.resetPasswordForEmail(value.email);
      checkAuthService(result.error);
      return respond({
        message: hosted
          ? "If this account exists, a recovery email is on its way."
          : "If this account exists, a recovery email is available in the local inbox.",
      });
    }
    if (action === "logout") {
      z.object({}).strict().parse(body);
      await verifyIdentity(request);
      const result = await auth.auth.admin.signOut(
        cookie(request, names().access),
        "global",
      );
      checkAuthService(result.error);
      if (result.error) throw new AppError("LOGOUT_FAILED", 503);
      const response = respond({ authenticated: false });
      setCookie(response, names().access, "", 0);
      setCookie(response, names().refresh, "", 0);
      return response;
    }
    if (action === "reset-password") {
      const value = z
        .object({ password: z.string().min(8).max(128) })
        .strict()
        .parse(body);
      await verifyIdentity(request);
      const session = await auth.auth.setSession({
        access_token: cookie(request, names().access),
        refresh_token: cookie(request, names().refresh),
      });
      checkAuthService(session.error);
      if (session.error) throw new AppError("UNAUTHORIZED", 401);
      const updated = await auth.auth.updateUser({ password: value.password });
      checkAuthService(updated.error);
      if (updated.error) throw new AppError("PASSWORD_UPDATE_FAILED", 422);
      const signedOut = await auth.auth.signOut({ scope: "global" });
      if (signedOut.error) throw new AppError("LOGOUT_FAILED", 503);
      const response = respond({ authenticated: false });
      setCookie(response, names().access, "", 0);
      setCookie(response, names().refresh, "", 0);
      return response;
    }
    throw new AppError("NOT_FOUND", 404);
  } catch (e) {
    return failure(e);
  }
}
