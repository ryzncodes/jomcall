import { test } from "node:test";
import assert from "node:assert/strict";
import { bookingFixture } from "../helpers/booking.ts";

// Draft schedules (2026-12-03): on the agent page weekly hours wait for
// Publish; closed dates go live at once (owner decision).
const settings = {
  name: "Kedai Contoh",
  languages: ["ms", "en"],
  manglish: false,
  greeting: "Hai, Kedai Contoh.",
  instructions: "",
  aiDisclosure: "Saya pembantu AI.",
  recordingEnabled: false,
  recordingDisclosure: "",
  voicePreference: "",
};
const week = (start: string, end: string) =>
  Array.from({ length: 7 }, () => [{ start, end }]);

async function setup() {
  const f = await bookingFixture();
  const agentPath = `/agents/${f.h.orgA.agentId}`;
  const path = `/locations/${f.h.orgA.locationId}/schedule`;
  const d = await f.req("GET", agentPath + "/draft");
  const saved = await f.req("PUT", agentPath + "/draft", { expectedRevision: d.body.data.revision, settings });
  assert.equal(saved.status, 200);
  const rev = async () => (await f.req("GET", agentPath + "/draft")).body.data.revision;
  const publish = async () => f.req("POST", agentPath + "/publish", { expectedRevision: await rev() });
  const read = async () => (await f.req("GET", path)).body.data;
  const put = async (body: Record<string, unknown>) => {
    const cur = await read();
    return f.req("PUT", path, { expectedRevision: cur.revision, timezone: "Asia/Kuala_Lumpur", closures: cur.closures, weekdays: cur.weekdays, ...body });
  };
  const at = (hhmm: string) => new Date(`${f.day}T${hhmm}:00+08:00`).toISOString();
  const confirmedBooking = async (hhmm: string) => {
    const b = await f.req("POST", "/bookings", { ...f.input, startAt: at(hhmm) });
    assert.equal(b.status, 200, JSON.stringify(b.body));
    await f.h.cleanup.query("update app.booking set status='confirmed' where id=$1", [b.body.data.id]);
    return b.body.data;
  };
  const live = async () =>
    (await f.h.cleanup.query("select weekdays,draft_weekdays from app.location_schedule where location_id=$1", [f.h.orgA.locationId])).rows[0];
  return { f, agentPath, path, publish, read, put, at, confirmedBooking, live };
}

test("a draft week waits for Publish; bookings keep the live week; Publish moves it live and freezes it", async () => {
  const x = await setup();
  try {
    const v1 = await x.publish();
    assert.equal(v1.status, 200);
    const saved = await x.put({ target: "draft", weekdays: week("12:00", "18:00") });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.data.pending, true);
    assert.equal(saved.body.data.draftAffected, 0);
    assert.deepEqual(saved.body.data.weekdays[0], [{ start: "12:00", end: "18:00" }]);
    assert.deepEqual(saved.body.data.liveWeekdays[0], [{ start: "09:00", end: "18:00" }]);
    // Live is untouched: a 09:00 booking is still taken.
    assert.deepEqual((await x.live()).weekdays[0], [{ start: "09:00", end: "18:00" }]);
    assert.equal((await x.f.req("POST", "/bookings", { ...x.f.input, startAt: x.at("09:00") })).status, 200);
    // The change list names the hours; the published version still has 09:00.
    const changes = (await x.f.req("GET", x.agentPath + "/changes")).body.data;
    assert.ok(changes.changes.some((c: any) => c.kind === "hours"));
    // Saving the live week again as a draft clears the draft.
    const back = await x.put({ target: "draft", weekdays: week("09:00", "18:00") });
    assert.equal(back.body.data.pending, false);
    assert.equal((await x.live()).draft_weekdays, null);
    await x.put({ target: "draft", weekdays: week("08:00", "18:00") });
    const v2 = await x.publish();
    assert.equal(v2.status, 200, JSON.stringify(v2.body));
    assert.deepEqual(v2.body.data.snapshot.hours[0].weekdays[0], [{ start: "08:00", end: "18:00" }]);
    const after = await x.live();
    assert.deepEqual(after.weekdays[0], [{ start: "08:00", end: "18:00" }]);
    assert.equal(after.draft_weekdays, null);
    const audits = (await x.f.h.cleanup.query("select action from app.audit_log where org_id=$1 and action like 'schedule.%' order by created_at", [x.f.h.orgA.id])).rows.map((r) => r.action);
    assert.ok(audits.includes("schedule.draft_updated") && audits.includes("schedule.published"));
  } finally {
    await x.f.close();
  }
});

test("closed dates go live at once and are refused at once over a booking; a draft week only warns, Publish refuses", async () => {
  const x = await setup();
  try {
    await x.confirmedBooking("09:00");
    // A closure on the booked day is refused at save, even on the draft path.
    const closure = await x.put({ target: "draft", closures: [{ date: x.f.day, reason: "Kecemasan" }] });
    assert.equal(closure.status, 409);
    assert.equal(closure.body.error.code, "BOOKINGS_AFFECTED");
    assert.equal(closure.body.error.count, 1);
    // A closure on another day is live straight away: no booking that day.
    const later = new Date(new Date(x.f.day + "T00:00:00Z").getTime() + 3 * 86400000).toISOString().slice(0, 10);
    const ok = await x.put({ target: "draft", closures: [{ date: later, reason: "Cuti" }] });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.pending, false);
    const blocked = await x.f.req("POST", "/bookings", { ...x.f.input, startAt: new Date(`${later}T10:00:00+08:00`).toISOString() });
    assert.notEqual(blocked.status, 200);
    // A draft week leaving the booking outside is kept with a warning count.
    const draft = await x.put({ target: "draft", weekdays: week("10:00", "18:00") });
    assert.equal(draft.status, 200);
    assert.equal(draft.body.data.draftAffected, 1);
    const refused = await x.publish();
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "BOOKINGS_AFFECTED");
    assert.equal(refused.body.error.count, 1);
    // Nothing moved: live keeps 09:00, the draft is kept, no version.
    const row = await x.live();
    assert.deepEqual(row.weekdays[0], [{ start: "09:00", end: "18:00" }]);
    assert.deepEqual(row.draft_weekdays[0], [{ start: "10:00", end: "18:00" }]);
    const versions = (await x.f.h.cleanup.query("select count(*)::int as n from app.agent_version where agent_id=$1", [x.f.h.orgA.agentId])).rows[0].n;
    assert.equal(versions, 0);
  } finally {
    await x.f.close();
  }
});

test("staff read the live week only; a live save drops the draft", async () => {
  const x = await setup();
  try {
    await x.put({ target: "draft", weekdays: week("12:00", "18:00") });
    const staff = (await x.f.api.request(x.f.h.staff, x.f.h.orgA.id, "GET", "/api/v1" + x.path)).body.data;
    assert.deepEqual(staff.weekdays[0], [{ start: "09:00", end: "18:00" }]);
    assert.equal("pending" in staff, false);
    assert.equal("draft_weekdays" in staff, false);
    // Guided setup (and every older caller) writes live and clears the draft.
    const live = await x.put({ weekdays: week("07:00", "18:00") });
    assert.equal(live.status, 200);
    assert.equal(live.body.data.pending, false);
    const row = await x.live();
    assert.deepEqual(row.weekdays[0], [{ start: "07:00", end: "18:00" }]);
    assert.equal(row.draft_weekdays, null);
  } finally {
    await x.f.close();
  }
});

test("a draft test session states the draft week", async () => {
  const x = await setup();
  try {
    await x.put({ target: "draft", weekdays: week("12:00", "18:00") });
    const rev = (await x.f.req("GET", x.agentPath + "/draft")).body.data.revision;
    const s = await x.f.req("POST", "/agent-tests", { agentId: x.f.h.orgA.agentId, locationId: x.f.h.orgA.locationId, source: { kind: "draft", expectedRevision: rev } });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    const snap = (await x.f.h.cleanup.query("select snapshot from app.test_session where id=$1", [s.body.data.id])).rows[0].snapshot;
    assert.deepEqual(snap.hours[0].weekdays[0], [{ start: "12:00", end: "18:00" }]);
  } finally {
    await x.f.close();
  }
});
