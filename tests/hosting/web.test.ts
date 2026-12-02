import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { appConfig, requireApp } from "../../web/lib/server/config.ts";
import { issueCsrf, requireMutation } from "../../web/lib/server/csrf.ts";
import { handleAuth } from "../../web/lib/server/auth.ts";
import { dispatchCore } from "../../web/lib/server/api.ts";
import { database, closeServices } from "../../web/lib/server/services.ts";
import { handleHealth } from "../../web/lib/server/health.ts";

// No database and no network: every case stops at a guard.
const saved = { ...process.env };
const ORIGIN = "https://app.example.test";
function set(values: Record<string, string | undefined>) {
  for (const key of Object.keys(process.env)) delete process.env[key];
  for (const [key, value] of Object.entries({ NODE_ENV: "test", ...values }))
    if (value !== undefined) process.env[key] = value;
}
const hosted = (extra: Record<string, string | undefined> = {}) =>
  set({
    JOMCALL_MODE: "hosted",
    APP_ORIGIN: ORIGIN,
    SUPABASE_URL: "https://ref.example.test",
    SUPABASE_ANON_KEY: "anon",
    CSRF_SECRET: "c".repeat(64),
    JOMCALL_DATABASE_HOSTS: "db.example.test",
    APP_DATABASE_URL:
      "postgresql://jomcall_app:pw@db.example.test:6543/postgres",
    JOMCALL_QUEUE_NAMESPACE: "staging",
    ...extra,
  });
const local = (extra: Record<string, string | undefined> = {}) =>
  set({
    JOMCALL_MODE: "local",
    LOCAL_ORIGIN: "http://127.0.0.1:4182",
    SUPABASE_URL: "http://127.0.0.1:54621",
    SUPABASE_ANON_KEY: "anon",
    CSRF_SECRET: "c".repeat(64),
    APP_DATABASE_URL: "postgresql://jomcall_app:pw@127.0.0.1:54622/postgres",
    ...extra,
  });
beforeEach(closeServices);
after(async () => {
  await closeServices();
  set(saved);
});

async function csrfPair() {
  const issued = issueCsrf();
  const cookie = issued.headers.getSetCookie()[0];
  return {
    cookie,
    pair: cookie.split(";")[0],
    token: (await issued.json()).data.token as string,
  };
}
const post = (origin: string | null, pair: string, token: string) =>
  new Request(ORIGIN + "/api/auth/login", {
    method: "POST",
    headers: {
      ...(origin === null ? {} : { origin }),
      cookie: pair,
      "x-csrf-token": token,
      "content-type": "application/json",
    },
    body: "{}",
  });

test("mock mode has no application API; local and hosted do", () => {
  set({ JOMCALL_MODE: "mock" });
  assert.throws(requireApp, /CAPABILITY_UNAVAILABLE/);
  set({});
  assert.throws(requireApp, /CAPABILITY_UNAVAILABLE/);
  local();
  requireApp();
  hosted();
  requireApp();
  set({ JOMCALL_MODE: "production" });
  assert.throws(requireApp, /INVALID_MODE/);
});

test("local mode still refuses a non-loopback origin or Supabase URL", () => {
  local();
  assert.equal(appConfig().origin, "http://127.0.0.1:4182");
  assert.equal(appConfig().hosted, false);
  local({ LOCAL_ORIGIN: ORIGIN });
  assert.throws(appConfig, /LOCAL_ORIGIN_REQUIRED/);
  local({ LOCAL_ORIGIN: undefined, APP_ORIGIN: ORIGIN });
  assert.throws(appConfig, /LOCAL_ORIGIN_REQUIRED/);
  local({ SUPABASE_URL: "https://ref.example.test" });
  assert.throws(appConfig, /LOCAL_ORIGIN_REQUIRED/);
  local({
    APP_DATABASE_URL:
      "postgresql://u:pw@db.example.test:5432/postgres?sslmode=require",
  });
  assert.throws(database, /LOCAL_DATABASE_REQUIRED/);
});

test("hosted mode refuses plain http, loopback and missing settings", () => {
  hosted();
  assert.equal(appConfig().origin, ORIGIN);
  assert.equal(appConfig().hosted, true);
  hosted({ APP_ORIGIN: "http://app.example.test" });
  assert.throws(appConfig, /HTTPS_REQUIRED: APP_ORIGIN/);
  hosted({ APP_ORIGIN: "https://127.0.0.1:4182" });
  assert.throws(appConfig, /HOSTED_LOOPBACK_REFUSED: APP_ORIGIN/);
  hosted({ APP_ORIGIN: undefined, LOCAL_ORIGIN: "http://127.0.0.1:4182" });
  assert.throws(appConfig, /APP_ORIGIN_REQUIRED/);
  hosted({ SUPABASE_URL: "http://127.0.0.1:54621" });
  assert.throws(appConfig, /HTTPS_REQUIRED: SUPABASE_URL/);
  hosted({ SUPABASE_ANON_KEY: undefined });
  assert.throws(appConfig, /SUPABASE_ANON_KEY_REQUIRED/);
  hosted({
    APP_DATABASE_URL: "postgresql://jomcall_app:pw@127.0.0.1:54622/postgres",
  });
  assert.throws(database, /HOSTED_LOOPBACK_REFUSED: APP_DATABASE_URL/);
  hosted({
    APP_DATABASE_URL:
      "postgresql://u:pw@db.example.test:5432/postgres?sslmode=disable",
  });
  assert.throws(database, /HOSTED_DATABASE_TLS_REQUIRED/);
  hosted({ JOMCALL_DATABASE_HOSTS: undefined });
  assert.throws(database, /HOSTED_DATABASE_HOSTS_REQUIRED/);
});

test("hosted cookies are Secure and __Host- prefixed; local cookies are unchanged", async () => {
  hosted();
  const h = await csrfPair();
  assert.match(
    h.cookie,
    /^__Host-jomcall_csrf=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=86400; Secure$/,
  );
  local();
  const l = await csrfPair();
  assert.match(
    l.cookie,
    /^ca_local_csrf=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=86400$/,
  );
});

test("hosted mutations need the configured origin exactly", async () => {
  hosted();
  const { pair, token } = await csrfPair();
  requireMutation(post(ORIGIN, pair, token));
  for (const origin of [
    null,
    "http://app.example.test",
    "https://app.example.test:8443",
    "https://evil.example.test",
    "https://app.example.test.evil.test",
    "http://127.0.0.1:4182",
    "null",
  ])
    assert.throws(
      () => requireMutation(post(origin, pair, token)),
      /CSRF_REJECTED/,
    );
  assert.throws(
    () => requireMutation(post(ORIGIN, pair, "0".repeat(64))),
    /CSRF_REJECTED/,
  );
  // A local-mode cookie name is not accepted in hosted mode.
  assert.throws(
    () =>
      requireMutation(
        post(
          ORIGIN,
          pair.replace("__Host-jomcall_csrf", "ca_local_csrf"),
          token,
        ),
      ),
    /CSRF_REJECTED/,
  );
});

test("local mutations still need the loopback origin exactly", async () => {
  local();
  const { pair, token } = await csrfPair();
  requireMutation(post("http://127.0.0.1:4182", pair, token));
  for (const origin of [
    ORIGIN,
    "http://localhost:4182",
    "http://127.0.0.1:4181",
  ])
    assert.throws(
      () => requireMutation(post(origin, pair, token)),
      /CSRF_REJECTED/,
    );
});

test("an emailed link spends nothing: it redirects to the button page on the configured origin, whatever the request host says", async () => {
  hosted();
  const hash = "a".repeat(40);
  // The Supabase URL here is unreachable: a redirect proves no token was
  // sent anywhere. A mail scanner or link preview loading the link leaves
  // the one-time token unused.
  for (const action of ["confirm", "recovery"]) {
    const response = await handleAuth(
      new Request(`https://evil.example.test/api/auth/${action}?token_hash=${hash}`, {
        headers: { host: "evil.example.test" },
      }),
    );
    assert.equal(response.status, 303);
    assert.equal(
      response.headers.get("location"),
      `${ORIGIN}/open-link?kind=${action}&token_hash=${hash}`,
    );
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  }
  // Anything but one well-formed token_hash is refused, with no redirect.
  for (const query of ["token_hash=xyz", `token_hash=${hash}&next=https://evil.example.test`, ""]) {
    const bad = await handleAuth(new Request(`${ORIGIN}/api/auth/confirm?${query}`));
    assert.ok(bad.status >= 400);
    assert.equal(bad.headers.get("location"), null);
  }
  // The button's POST needs the same-origin CSRF pair like every mutation.
  const bare = await handleAuth(
    new Request(ORIGIN + "/api/auth/confirm", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ tokenHash: hash }),
    }),
  );
  assert.equal(bare.status, 403);
});

test("a broken hosted setting is an error, never mock data", async () => {
  hosted({ APP_ORIGIN: "http://app.example.test" });
  const auth = await handleAuth(new Request(ORIGIN + "/api/auth/csrf"));
  assert.equal(auth.status, 500);
  assert.deepEqual((await auth.json()).error.code, "INTERNAL_ERROR");
  const api = await dispatchCore(new Request(ORIGIN + "/api/v1/session"));
  assert.ok(api.status === 401 || api.status === 500);
  assert.equal((await api.json()).ok, false);
  set({ JOMCALL_MODE: "mock" });
  assert.equal(
    (await dispatchCore(new Request(ORIGIN + "/api/v1/session"))).status,
    503,
  );
});

test("the public session probe answers a signed-out visitor with 200, not 401", async () => {
  // No access cookie: answered at once, with no call to the auth service
  // (this test has no network, so a call would fail the request).
  hosted();
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    throw new Error("no network in this test");
  }) as typeof fetch;
  try {
    const r = await handleAuth(new Request(ORIGIN + "/api/auth/session"));
    assert.equal(r.status, 200);
    assert.match(r.headers.get("cache-control") ?? "", /no-store/);
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.data.email, null);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
  }
  // The app's own session read still refuses a signed-out caller.
  const api = await dispatchCore(new Request(ORIGIN + "/api/v1/session"));
  assert.notEqual(api.status, 200);
  // Only GET: the probe is not a mutation.
  const posted = await handleAuth(
    new Request(ORIGIN + "/api/auth/session", { method: "POST" }),
  );
  assert.notEqual(posted.status, 200);
});

test("the health route reports mode and database without naming any value", async () => {
  set({ JOMCALL_MODE: "mock" });
  const mock = await handleHealth();
  assert.equal(mock.status, 200);
  assert.deepEqual(await mock.json(), { ok: true, mode: "mock" });
  // Hosted, with a database that cannot be reached: 503 and no detail.
  hosted({
    APP_DATABASE_URL: "postgresql://jomcall_app:pw@db.example.test:1/postgres",
  });
  const down = await handleHealth();
  assert.equal(down.status, 503);
  const text = await down.text();
  assert.deepEqual(JSON.parse(text), {
    ok: false,
    mode: "hosted",
    database: false,
  });
  assert.doesNotMatch(text, /example\.test|pw|jomcall_app/);
  hosted({ APP_ORIGIN: undefined });
  const broken = await handleHealth();
  assert.equal(broken.status, 503);
  assert.deepEqual(await broken.json(), {
    ok: false,
    mode: "hosted",
    database: false,
  });
});

test("the health route retries once when a pooled connection was dropped", async () => {
  // Each case replaces the pool's query; nothing reaches the network.
  const run = async (failures: unknown[]) => {
    await closeServices();
    hosted();
    let calls = 0;
    database().pool.query = (async () => {
      const failure = failures[calls++];
      if (failure) throw failure;
      return { rows: [{ "?column?": 1 }] };
    }) as never;
    const res = await handleHealth();
    return { status: res.status, body: await res.text(), calls };
  };
  const dropped = Error("Connection terminated unexpectedly");
  const once = await run([dropped]);
  assert.equal(once.status, 200);
  assert.deepEqual(JSON.parse(once.body), { ok: true, mode: "hosted", database: true });
  assert.equal(once.calls, 2);
  const reset = Object.assign(Error("read ECONNRESET"), { code: "ECONNRESET" });
  assert.equal((await run([reset])).calls, 2);
  // Still down on the retry: false, no detail.
  const twice = await run([dropped, reset]);
  assert.equal(twice.status, 503);
  assert.deepEqual(JSON.parse(twice.body), { ok: false, mode: "hosted", database: false });
  assert.doesNotMatch(twice.body, /terminated|ECONNRESET/);
  // A server error is not a dropped connection: no retry.
  const denied = await run([Object.assign(Error("permission denied"), { code: "42501" })]);
  assert.equal(denied.status, 503);
  assert.equal(denied.calls, 1);
  await closeServices();
});
