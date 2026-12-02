// Bookings made directly by the agent on a real phone call (design
// docs/superpowers/specs/2026-12-03-bookings-from-calls-design.md).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { phoneFixture, fakeNumber } from "../helpers/phone.ts";
import { end, sentence, toolEvent } from "../helpers/voice-turn.ts";

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
type F = Awaited<ReturnType<typeof phoneFixture>>;
type Call = { callId: string; token: string };

const agentBooks = (f: F, on: boolean, resourceId = f.resource.id) =>
  f.h.cleanup.query("update app.booking_resource set agent_books=$2 where id=$1", [resourceId, on]);
const args = (f: F) => ({ resourceId: f.resource.id, startAt: f.slotStart, title: "Contoh appointment" });

async function live(f: F, caller: string | null = fakeNumber()) {
  return (await f.ring(await f.addNumber(), caller)).result as Call;
}
const book = (f: F) =>
  f.scripted([toolEvent("book_slot", args(f)), end("")], [sentence("Okay."), end("Okay.")]);
// Turn 1 reads back, turn 2 the caller says yes: the read-back check passes.
async function readBackAndYes(f: F, call: Call) {
  await f.turn(call, "Book Contoh Room tomorrow at nine", book(f).model);
  const yes = book(f);
  await f.turn(call, "Ya, betul", yes.model);
  return yes;
}
const steps = async (f: F, callId: string) =>
  (
    await f.h.cleanup.query(
      "select result from app.call_tool_step where call_id=$1 order by created_at,step",
      [callId],
    )
  ).rows.map((r) => r.result);
const bookings = async (f: F) =>
  (
    await f.h.cleanup.query(
      "select * from app.booking where org_id=$1 and resource_id=$2 order by created_at",
      [f.h.orgA.id, f.resource.id],
    )
  ).rows;

test("switch off: the read-back yes records a proposal for staff, as before", async () => {
  const f = await phoneFixture();
  try {
    await f.publish();
    const call = await live(f);
    const yes = await readBackAndYes(f, call);
    // The prompt of a business with the switch off is unchanged.
    assert.doesNotMatch(yes.seen[0].stable, /book_slot can confirm a booking by itself/);
    const recorded = await f.proposals(call.callId);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].state, "pending");
    assert.equal(recorded[0].booking_id, null);
    assert.equal((await bookings(f)).length, 0);
    await f.calls.end(call.callId, sha(call.token), { reason: "hangup" });
    assert.equal((await f.row(call.callId)).outcome, "booking_proposed");
  } finally {
    await f.close();
  }
});

test("switch on: the agent confirms a free slot, links it, and the queue item is done", async () => {
  const f = await phoneFixture();
  try {
    await f.publish();
    await agentBooks(f, true);
    const call = await live(f);
    const yes = await readBackAndYes(f, call);
    const result = (await steps(f, call.callId)).at(-1);
    assert.equal(result.kind, "booked");
    assert.equal(Date.parse(result.booking.startAt), Date.parse(f.slotStart));
    // The model sees the structured result, which decides what it says.
    assert.match(JSON.stringify(yes.seen[1].messages), /booked/);
    assert.match(yes.seen[0].stable, /book_slot can confirm a booking by itself/);
    assert.match(result.booking.startAt, /\+08:00$/);

    const [b] = await bookings(f);
    assert.equal(b.status, "confirmed");
    assert.equal(b.source, "phone_agent");
    assert.equal(b.creator_id, null);
    assert.equal(b.call_id, call.callId);
    assert.equal(b.contact_id, (await f.row(call.callId)).contact_id);
    assert.equal(b.title, "Contoh appointment");

    const [p] = await f.proposals(call.callId);
    assert.equal(p.booking_id, b.id);
    assert.equal(p.state, "done");
    const audit = await f.h.cleanup.query(
      "select actor_id from app.audit_log where action='booking.agent_confirmed' and target_id=$1",
      [b.id],
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].actor_id, null);

    // The follow-up item is created done with its booking (no Confirm button).
    const item = (
      await f.h.cleanup.query("select * from app.follow_up where call_proposal_id=$1", [p.id])
    ).rows[0];
    assert.equal(item.state, "done");
    assert.equal(item.booking_id, b.id);
    assert.equal(item.closed_by, null);

    // The slot is no longer offered.
    const slots = await f.req(
      "GET",
      `/booking-availability?resourceId=${f.resource.id}&fromDate=${f.day}&days=1`,
    );
    assert.ok(!slots.body.data.items.some((s: { startAt: string }) => s.startAt === b.start_at.toISOString()));

    await f.calls.end(call.callId, sha(call.token), { reason: "hangup" });
    assert.equal((await f.row(call.callId)).outcome, "booked");
  } finally {
    await f.close();
  }
});

test("a slot taken before the yes: nothing is recorded and the agent hears slot_taken", async () => {
  const f = await phoneFixture();
  try {
    await f.publish();
    await agentBooks(f, true);
    const call = await live(f);
    await f.turn(call, "Book Contoh Room tomorrow at nine", book(f).model);
    // Staff book the same slot meanwhile.
    const req = await f.req("POST", "/bookings", f.input);
    assert.equal(req.status, 200, JSON.stringify(req.body));
    const ok = await f.req("POST", `/bookings/${req.body.data.id}/confirm`, { expectedRevision: 1 });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    await f.turn(call, "Ya, betul", book(f).model);
    assert.equal((await steps(f, call.callId)).at(-1).kind, "slot_taken");
    assert.equal((await f.proposals(call.callId)).length, 0);
    assert.equal((await f.row(call.callId)).pending_readback, null);
    assert.equal((await bookings(f)).filter((b) => b.status === "confirmed").length, 1);
  } finally {
    await f.close();
  }
});

test("a withheld caller has no contact: a proposal for staff, no booking", async () => {
  const f = await phoneFixture();
  try {
    await f.publish();
    await agentBooks(f, true);
    const call = await live(f, null);
    await readBackAndYes(f, call);
    const [p] = await f.proposals(call.callId);
    assert.equal(p.booking_id, null);
    assert.equal(p.state, "pending");
    assert.equal((await steps(f, call.callId)).at(-1).kind, "proposal");
    assert.equal((await bookings(f)).length, 0);
  } finally {
    await f.close();
  }
});

test("outside open hours or on another location's resource: a proposal, no booking", async () => {
  const f = await phoneFixture();
  try {
    await f.publish();
    await agentBooks(f, true);
    // The fixture schedule is 09:00-18:00; 20:00 is closed.
    const late = { ...args(f), startAt: `${f.day}T20:00:00+08:00` };
    const call = await live(f);
    const lateBook = () =>
      f.scripted([toolEvent("book_slot", late), end("")], [sentence("Okay."), end("Okay.")]);
    await f.turn(call, "Book at eight tonight", lateBook().model);
    await f.turn(call, "Ya betul", lateBook().model);
    const [p] = await f.proposals(call.callId);
    assert.equal(p.booking_id, null);
    assert.equal((await bookings(f)).length, 0);
  } finally {
    await f.close();
  }
});

test("a turn talked over after booking withdraws the booking; a hang-up keeps it", async () => {
  const f = await phoneFixture();
  try {
    await f.publish();
    await agentBooks(f, true);
    const call = await live(f);
    await f.turn(call, "Book Contoh Room tomorrow at nine", book(f).model);
    // Turn 2 driven by hand so it is still running when the caller talks over it.
    const hash = sha(call.token);
    const env = await f.calls.voiceBegin(call.callId, hash, { input: "Ya, betul", clientTurnId: randomUUID() });
    const access = f.calls.access(env);
    const result = await access.record(
      0,
      { name: "book_slot", args: args(f) } as never,
      { kind: "proposal", proposal: { kind: "booking", details: args(f) } },
    );
    assert.equal((result as { kind: string }).kind, "booked");
    assert.equal((await bookings(f))[0].status, "confirmed");
    await f.calls.voiceBegin(call.callId, hash, { input: "Eh tunggu", clientTurnId: randomUUID() });
    const [b] = await bookings(f);
    assert.equal(b.status, "cancelled");
    assert.equal((await f.proposals(call.callId)).length, 0);
    const audit = await f.h.cleanup.query(
      "select 1 from app.audit_log where action='booking.agent_withdrawn' and target_id=$1",
      [b.id],
    );
    assert.equal(audit.rows.length, 1);

    // A second call books and hangs up mid-turn: the booking stands.
    const other = await live(f);
    await f.turn(other, "Book Contoh Room tomorrow at nine", book(f).model);
    const h2 = sha(other.token);
    const env2 = await f.calls.voiceBegin(other.callId, h2, { input: "Ya, betul", clientTurnId: randomUUID() });
    await f.calls.access(env2).record(
      0,
      { name: "book_slot", args: args(f) } as never,
      { kind: "proposal", proposal: { kind: "booking", details: args(f) } },
    );
    await f.calls.end(other.callId, h2, { reason: "hangup" });
    const kept = (await bookings(f)).filter((x) => x.status === "confirmed");
    assert.equal(kept.length, 1);
    assert.equal(kept[0].call_id, other.callId);
    assert.equal((await f.row(other.callId)).outcome, "booked");
    const item = (
      await f.h.cleanup.query("select state,booking_id from app.follow_up where call_id=$1", [other.callId])
    ).rows[0];
    assert.equal(item.state, "done");
    assert.equal(item.booking_id, kept[0].id);
  } finally {
    await f.close();
  }
});

test("two callers saying yes to the same slot at once: exactly one booking", async () => {
  const f = await phoneFixture();
  try {
    await f.publish();
    await agentBooks(f, true);
    const a = await live(f);
    const b = await live(f);
    await f.turn(a, "Book Contoh Room tomorrow at nine", book(f).model);
    await f.turn(b, "Book Contoh Room tomorrow at nine", book(f).model);
    await Promise.all([f.turn(a, "Ya betul", book(f).model), f.turn(b, "Ya betul", book(f).model)]);
    const kinds = [(await steps(f, a.callId)).at(-1).kind, (await steps(f, b.callId)).at(-1).kind].sort();
    assert.deepEqual(kinds, ["booked", "slot_taken"]);
    assert.equal((await bookings(f)).filter((x) => x.status === "confirmed").length, 1);
  } finally {
    await f.close();
  }
});

test("a staff transaction holding the resource does not stall the call: it falls back to a proposal", async () => {
  const f = await phoneFixture();
  try {
    await f.publish();
    await agentBooks(f, true);
    const call = await live(f);
    await f.turn(call, "Book Contoh Room tomorrow at nine", book(f).model);
    const hold = await f.h.cleanup.connect();
    try {
      await hold.query("begin");
      await hold.query("select id from app.booking_resource where id=$1 for update", [f.resource.id]);
      const started = Date.now();
      await f.turn(call, "Ya, betul", book(f).model);
      assert.ok(Date.now() - started < 8000);
      await hold.query("rollback");
    } finally {
      hold.release();
    }
    const [p] = await f.proposals(call.callId);
    assert.equal(p.booking_id, null);
    assert.equal(p.state, "pending");
  } finally {
    await f.close();
  }
});
