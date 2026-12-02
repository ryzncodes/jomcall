import { test } from "node:test";
import assert from "node:assert/strict";
import { bookingFixture } from "../helpers/booking.ts";

// The agent page's hours screen names how many appointments are in the way.
test("a schedule save refused for bookings names how many are affected", async () => {
  const f = await bookingFixture();
  try {
    const path = `/locations/${f.h.orgA.locationId}/schedule`;
    const at = (hhmm: string) =>
      new Date(`${f.day}T${hhmm}:00+08:00`).toISOString();
    for (const t of ["09:00", "10:00"]) {
      const b = await f.req("POST", "/bookings", { ...f.input, startAt: at(t) });
      assert.equal(b.status, 200, JSON.stringify(b.body));
      // Only confirmed bookings are checked against the hours.
      await f.h.cleanup.query(
        "update app.booking set status='confirmed' where id=$1",
        [b.body.data.id],
      );
    }
    const cur = (await f.req("GET", path)).body.data;
    // Opening at 09:30 leaves the 09:00 booking outside; closed leaves both.
    const late = await f.req("PUT", path, {
      expectedRevision: cur.revision,
      timezone: "Asia/Kuala_Lumpur",
      weekdays: Array.from({ length: 7 }, () => [
        { start: "09:30", end: "18:00" },
      ]),
      closures: [],
    });
    assert.equal(late.status, 409, JSON.stringify(late.body));
    assert.equal(late.body.error.code, "BOOKINGS_AFFECTED");
    assert.equal(late.body.error.count, 1);
    const closed = await f.req("PUT", path, {
      expectedRevision: cur.revision,
      timezone: "Asia/Kuala_Lumpur",
      weekdays: Array.from({ length: 7 }, () => []),
      closures: [],
    });
    assert.equal(closed.status, 409);
    assert.equal(closed.body.error.count, 2);
    // Other errors carry no count.
    const stale = await f.req("PUT", path, {
      expectedRevision: cur.revision + 5,
      timezone: "Asia/Kuala_Lumpur",
      weekdays: cur.weekdays,
      closures: [],
    });
    assert.equal(stale.body.error.code, "CONFLICT");
    assert.equal("count" in stale.body.error, false);
  } finally {
    await f.close();
  }
});
