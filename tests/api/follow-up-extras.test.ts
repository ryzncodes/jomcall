// Follow-up extras through the web dispatcher (follow-up extras design, E1
// and E4): adding a follow-up by hand and each member's notification
// switches. Local database only; fake data.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createHarness } from "../helpers/local.ts";
import { createApiHarness } from "../helpers/api.ts";

type Harness = Awaited<ReturnType<typeof createHarness>>;

async function setup() {
  const h = await createHarness();
  const api = await createApiHarness(h);
  const send = (who: Harness["alice"], method: string, path: string, body?: unknown, key = randomUUID()) =>
    api.request(who, h.orgA.id, method, "/api/v1" + path, body, method === "GET" ? {} : { "idempotency-key": key });
  return { h, send, close: async () => { await api.close(); await h.close(); } };
}

test("createFollowUp adds a manual item; staff cannot give it to someone else", async () => {
  const { h, send, close } = await setup();
  try {
    const key = randomUUID();
    const made = await send(h.staff, "POST", "/follow-ups", { text: "Hantar sebut harga kepada pelanggan.", assigneeUserId: h.staff.userId }, key);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const item = made.body.data;
    assert.equal(item.source, "manual");
    assert.equal(item.kind, "task");
    assert.deepEqual(item.details, { text: "Hantar sebut harga kepada pelanggan." });
    assert.equal(item.created_by.userId, h.staff.userId);
    assert.equal(item.created_by.name, h.staff.confirmedEmail);
    assert.equal(item.assignee.userId, h.staff.userId);
    assert.equal(item.contact, null);
    // The same key returns the same item, not a second one.
    const again = await send(h.staff, "POST", "/follow-ups", { text: "Hantar sebut harga kepada pelanggan.", assigneeUserId: h.staff.userId }, key);
    assert.equal(again.body.data.id, item.id);
    const list = await send(h.alice, "GET", "/follow-ups?view=open");
    assert.deepEqual(list.body.data.items.map((f: { id: string }) => f.id), [item.id]);
    const mine = await send(h.staff, "GET", "/follow-ups?view=mine");
    assert.equal(mine.body.data.items.length, 1);

    const refused = await send(h.staff, "POST", "/follow-ups", { text: "x", assigneeUserId: h.alice.userId });
    assert.equal(refused.status, 403);
    assert.equal((await send(h.staff, "POST", "/follow-ups", { text: "   " })).status, 422);
    assert.equal((await send(h.staff, "POST", "/follow-ups", { text: "x", extra: 1 })).status, 422);
    const otherContact = (await h.cleanup.query("insert into app.contact(org_id,name)values($1,'Lain')returning id", [h.orgB.id])).rows[0].id;
    assert.equal((await send(h.alice, "POST", "/follow-ups", { text: "x", contactId: otherContact })).status, 404);

    // Done like any item.
    const done = await send(h.staff, "POST", `/follow-ups/${item.id}/close`, { expectedRevision: item.revision, state: "done" });
    assert.equal(done.status, 200);
    assert.equal(done.body.data.state, "done");
    const audit = await h.cleanup.query("select action from app.audit_log where org_id=$1 and target_id=$2 order by created_at", [h.orgA.id, item.id]);
    assert.deepEqual(audit.rows.map((r) => r.action), ["follow_up.create", "follow_up.close"]);
  } finally {
    await close();
  }
});

test("notification settings: defaults, save, stale revision, per member", async () => {
  const { h, send, close } = await setup();
  try {
    const first = await send(h.staff, "GET", "/notification-settings");
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.data, { newItems: true, assigned: true, overdue: true, morning: false, weekly: true, revision: 0 });
    const saved = await send(h.staff, "PUT", "/notification-settings", {
      newItems: true,
      assigned: false,
      overdue: true,
      morning: true,
      weekly: true,
      expectedRevision: 0,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.data, { newItems: true, assigned: false, overdue: true, morning: true, weekly: true, revision: 1 });
    const stale = await send(h.staff, "PUT", "/notification-settings", {
      newItems: true,
      assigned: true,
      overdue: true,
      morning: true,
      weekly: true,
      expectedRevision: 0,
    });
    assert.equal(stale.status, 409);
    // The owner's switches are their own.
    assert.equal((await send(h.alice, "GET", "/notification-settings")).body.data.revision, 0);
  } finally {
    await close();
  }
});
