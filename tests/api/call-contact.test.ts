// The call read's link to the caller's contact and the call list's contact
// filters (one contact, known or unknown callers). Local database only;
// fake names and numbers.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createHarness } from "../helpers/local.ts";
import { createApiHarness } from "../helpers/api.ts";

type Harness = Awaited<ReturnType<typeof createHarness>>;
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const fakePhone = () => "+6011" + String(Math.floor(Math.random() * 9000000) + 1000000);
const WORDS = "Rahsia panggilan: jangan tunjuk kepada staf.";

async function setup() {
  const h = await createHarness();
  const api = await createApiHarness(h);
  const get = (who: Harness["alice"], org: string, path: string) => api.request(who, org, "GET", "/api/v1" + path);
  const q = (sql: string, values: unknown[] = []) => h.cleanup.query(sql, values);
  const contact = async (name: string) =>
    (await q("insert into app.contact(org_id,name,phone_e164)values($1,$2,$3)returning id", [h.orgA.id, name, fakePhone()]))
      .rows[0].id as string;
  const call = async (contactId: string | null, at: string, caller: string | null = fakePhone()) => {
    const id = (
      await q(
        `insert into app.call(org_id,namespace,location_id,agent_id,snapshot,dialled_e164,caller_e164,contact_id,sip_call_id,room,participant_identity,token_hash,started_at)
         values($1,$2,$3,$4,'{}','+60112223333',$5,$6,'SCL_'||gen_random_uuid(),'room-a','sip_a',$7,$8)returning id`,
        [h.orgA.id, h.namespace, h.orgA.locationId, h.orgA.agentId, caller, contactId, sha("t" + randomUUID()), at],
      )
    ).rows[0].id as string;
    await q(
      "insert into app.call_turn(org_id,call_id,client_turn_id,input,answer,state,completed_at)values($1,$2,$3,$4,'Baik.','completed',now())",
      [h.orgA.id, id, randomUUID(), WORDS],
    );
    return id;
  };
  return { h, get, q, contact, call, close: async () => { await api.close(); await h.close(); } };
}

const ids = (page: { items: { id: string }[] }) => page.items.map((c) => c.id);

test("the call read links the caller's contact for every role, never across workspaces", async () => {
  const { h, get, contact, call, close } = await setup();
  try {
    const aminah = await contact("Aminah Contoh");
    const known = await call(aminah, "2026-11-20T09:00:00+08:00");
    const unknown = await call(null, "2026-11-20T10:00:00+08:00", null);
    for (const who of [h.alice, h.staff]) {
      const d = (await get(who, h.orgA.id, `/calls/${known}`)).body.data;
      assert.deepEqual(d.contact, { id: aminah, name: "Aminah Contoh" });
      // The link adds no column to the row and no words for staff.
      assert.equal("contact_id" in d, false);
      if (who === h.staff) {
        assert.equal(d.turns, null);
        assert.ok(!JSON.stringify(d).includes(WORDS));
      }
      assert.equal((await get(who, h.orgA.id, `/calls/${unknown}`)).body.data.contact, null);
    }
    assert.equal((await get(h.bob, h.orgB.id, `/calls/${known}`)).status, 404);
  } finally {
    await close();
  }
});

test("the call list keeps one contact's calls, or known or unknown callers, and pages within the filter", async () => {
  const { h, get, contact, call, close } = await setup();
  try {
    const aminah = await contact("Aminah Contoh");
    const badrul = await contact("Badrul Contoh");
    const a1 = await call(aminah, "2026-11-20T09:00:00+08:00");
    const b1 = await call(badrul, "2026-11-20T09:30:00+08:00");
    const u1 = await call(null, "2026-11-20T10:00:00+08:00");
    const a2 = await call(aminah, "2026-11-20T11:00:00+08:00");
    const u2 = await call(null, "2026-11-20T12:00:00+08:00", null);
    const list = async (query: string, who = h.staff) => {
      const r = await get(who, h.orgA.id, "/calls" + query);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body.data;
    };
    assert.deepEqual(ids(await list("")), [u2, a2, u1, b1, a1]);
    assert.deepEqual(ids(await list(`?contact=${aminah}`)), [a2, a1]);
    assert.deepEqual(ids(await list("?caller=known")), [a2, b1, a1]);
    assert.deepEqual(ids(await list("?caller=unknown")), [u2, u1]);
    // Paging stays inside the filter.
    const first = await list(`?contact=${aminah}&limit=1`);
    assert.deepEqual(ids(first), [a2]);
    assert.ok(first.nextCursor);
    const second = await list(`?contact=${aminah}&limit=1&cursor=${first.nextCursor}`);
    assert.deepEqual(ids(second), [a1]);
    assert.equal(second.nextCursor, null);
    // Bad values are refused; another workspace's contact finds nothing.
    assert.equal((await get(h.staff, h.orgA.id, "/calls?contact=nope")).status, 422);
    assert.equal((await get(h.staff, h.orgA.id, "/calls?caller=maybe")).status, 422);
    assert.deepEqual(ids((await get(h.bob, h.orgB.id, `/calls?contact=${aminah}`)).body.data), []);
  } finally {
    await close();
  }
});
