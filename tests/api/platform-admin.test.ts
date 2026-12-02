// Hosted admin, web half: /api/v1/admin/* answers 404 to anyone who is not a
// platform operator on JOMCALL_OPERATOR_ALLOW, and the database refuses the
// reads until the session has a second factor.
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "../helpers/local.ts";
import { dispatchAdmin } from "../../web/lib/server/admin-api.ts";
import { closeServices } from "../../web/lib/server/services.ts";
import { operatorChange } from "../../scripts/hosted/operator-core.ts";

const get = (actor: { token: string; refreshToken: string } | null, path: string) =>
  dispatchAdmin(
    new Request("http://127.0.0.1:4182/api/v1/admin" + path, {
      headers: actor ? { cookie: `ca_local_access=${actor.token}; ca_local_refresh=${actor.refreshToken}` } : {},
    }),
  ).then(async (r) => ({ status: r.status, body: await r.json() }));

test("the admin API is not found for strangers and asks operators for a second factor", async () => {
  process.env.JOMCALL_MODE = "local";
  const h = await createHarness();
  const saved = process.env.JOMCALL_OPERATOR_ALLOW;
  try {
    const db = await h.cleanup.connect();
    try {
      await operatorChange(db, { action: "add", email: h.bob.confirmedEmail, operator: "Test Operator" });
    } finally {
      db.release();
    }
    // No list set: nobody, not even the operator.
    delete process.env.JOMCALL_OPERATOR_ALLOW;
    assert.equal((await get(h.bob, "/status")).status, 404);
    // A malformed list fails closed.
    process.env.JOMCALL_OPERATOR_ALLOW = "not-an-address";
    assert.equal((await get(h.bob, "/status")).status, 404);
    process.env.JOMCALL_OPERATOR_ALLOW = `${h.bob.confirmedEmail},${h.alice.confirmedEmail}`;
    // Signed out: 401, so the page can refresh once.
    assert.equal((await get(null, "/status")).status, 401);
    // On the list but not in the operator table.
    assert.equal((await get(h.alice, "/status")).status, 404);
    assert.equal((await get(h.alice, "/overview")).status, 404);
    // In the table but not on the list.
    process.env.JOMCALL_OPERATOR_ALLOW = h.alice.confirmedEmail;
    assert.equal((await get(h.bob, "/status")).status, 404);
    process.env.JOMCALL_OPERATOR_ALLOW = h.bob.confirmedEmail;
    const status = await get(h.bob, "/status");
    assert.equal(status.status, 200);
    assert.equal(status.body.data.aal, "aal1");
    assert.equal(status.body.data.factor, "none");
    const refused = await get(h.bob, "/overview");
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.code, "OPERATOR_MFA_REQUIRED");
    await h.cleanup.query("update auth.sessions set aal='aal2' where id=$1", [h.bob.sessionId]);
    const overview = await get(h.bob, "/overview");
    assert.equal(overview.status, 200);
    assert.ok(overview.body.data.workspaces >= 2);
    assert.equal((await get(h.bob, "/tenants/" + h.orgA.id)).status, 200);
    assert.equal((await get(h.bob, "/signals?days=99")).status, 422);
    assert.equal((await get(h.bob, "/nothing-here")).status, 404);
  } finally {
    if (saved === undefined) delete process.env.JOMCALL_OPERATOR_ALLOW;
    else process.env.JOMCALL_OPERATOR_ALLOW = saved;
    await h.cleanup.query("delete from app.platform_operator where user_id=$1", [h.bob.userId]);
    await h.close();
    await closeServices();
  }
});
