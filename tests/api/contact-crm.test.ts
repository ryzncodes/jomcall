// Contact fields, duplicates, merge and unmerge, CSV import and export, and
// PDPA over all of them (contact fields design, 2026-12-03). Made-up names,
// numbers and addresses only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "../helpers/local.ts";
import { createApiHarness } from "../helpers/api.ts";
import { Engine } from "../../engine/src/engine.ts";
import { parseCsv } from "../../packages/contracts/src/csv.ts";

type Harness = Awaited<ReturnType<typeof createHarness>>;
type Api = Awaited<ReturnType<typeof createApiHarness>>;
function clients(h: Harness, api: Api) {
  const req = (method: string, path: string, body?: unknown) =>
    api.request(h.alice, h.orgA.id, method, "/api/v1" + path, body);
  const staff = (method: string, path: string, body?: unknown) =>
    api.request(h.staff, h.orgA.id, method, "/api/v1" + path, body);
  return { req, staff };
}

test("custom fields: owners define up to 10, values are typed, staff edit values only", async () => {
  const h = await createHarness(),
    api = await createApiHarness(h);
  try {
    const { req, staff } = clients(h, api);
    assert.equal(
      (await staff("POST", "/contact-fields", { label: "Kereta", kind: "text" }))
        .status,
      403,
    );
    const car = (
      await req("POST", "/contact-fields", { label: "Kereta", kind: "text" })
    ).body.data;
    const plan = (
      await req("POST", "/contact-fields", {
        label: "Pakej",
        kind: "choice",
        options: ["Asas", "Premium"],
      })
    ).body.data;
    const visit = (
      await req("POST", "/contact-fields", { label: "Lawatan", kind: "date" })
    ).body.data;
    assert.equal(
      (await req("POST", "/contact-fields", { label: "kereta", kind: "text" }))
        .status,
      409,
    );
    for (let i = 0; i < 7; i++)
      assert.equal(
        (await req("POST", "/contact-fields", { label: "Medan " + i, kind: "number" }))
          .status,
        200,
      );
    const over = await req("POST", "/contact-fields", { label: "Lebih", kind: "yes_no" });
    assert.equal(over.status, 409);
    assert.equal(over.body.error.code, "FIELD_LIMIT");
    // Archiving frees a slot; values stay.
    const archived = await req("PATCH", `/contact-fields/${visit.id}`, {
      expectedRevision: 1,
      label: "Lawatan",
      options: [],
      position: visit.position,
      archived: true,
    });
    assert.equal(archived.status, 200);
    assert.equal(
      (await req("POST", "/contact-fields", { label: "Lebih", kind: "yes_no" })).status,
      200,
    );

    const c = (
      await staff("POST", "/contacts", {
        name: "Contoh Medan",
        phone: "+60120000101",
        preferredLanguage: "ms",
        email: "Medan@Contoh.test",
        tags: ["VIP", "vip", "kedai"],
        leadStatus: "follow_up",
        source: "walk_in",
        custom: { [car.id]: "Myvi", [plan.id]: "premium" },
      })
    ).body.data;
    assert.equal(c.email, "medan@contoh.test");
    assert.deepEqual(c.tags, ["vip", "kedai"]);
    assert.equal(c.lead_status, "follow_up");
    assert.deepEqual(c.custom, { [car.id]: "Myvi", [plan.id]: "Premium" });
    const bad = await staff("PATCH", `/contacts/${c.id}`, {
      expectedRevision: c.revision,
      name: c.name,
      phone: c.phone_e164,
      preferredLanguage: "ms",
      custom: { [plan.id]: "Emas" },
    });
    assert.equal(bad.status, 422);
    assert.equal(bad.body.error.code, "INVALID_FIELD_VALUE");
    const cleared = await staff("PATCH", `/contacts/${c.id}`, {
      expectedRevision: c.revision,
      name: c.name,
      phone: c.phone_e164,
      preferredLanguage: "ms",
      custom: { [car.id]: null },
      leadStatus: "customer",
    });
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.body.data.custom, { [plan.id]: "Premium" });
    assert.equal(cleared.body.data.email, "medan@contoh.test");

    const byTag = (await req("GET", "/contacts?tag=vip")).body.data.items;
    assert.deepEqual(byTag.map((x: { id: string }) => x.id), [c.id]);
    assert.equal(
      (await req("GET", "/contacts?status=new")).body.data.items.length,
      0,
    );
    assert.equal(
      (await req("GET", "/contacts?search=medan%40contoh")).body.data.items.length,
      1,
    );
  } finally {
    await api.close();
    await h.close();
  }
});

test("duplicates, shared number, merge and unmerge keep history and the stricter do-not-contact", async () => {
  const h = await createHarness(),
    api = await createApiHarness(h);
  try {
    const { req, staff } = clients(h, api);
    const make = async (name: string, phone: string | null, extra = {}) =>
      (
        await req("POST", "/contacts", {
          name,
          phone,
          preferredLanguage: "en",
          ...extra,
        })
      ).body.data;
    const a = await make("Contoh Satu", "+60120000201", { tags: ["lama"] });
    const b = await make("Contoh Dua", "+60120000201", {
      email: "dua@contoh.test",
      tags: ["baru"],
      leadStatus: "booked",
    });
    const links = (await req("GET", `/contacts/${b.id}/duplicates`)).body.data;
    assert.equal(links.sharedNumber.primaryId, a.id);
    assert.equal(links.suggestions[0].id, a.id);
    assert.deepEqual(links.suggestions[0].reasons, ["phone"]);

    // "Not the same person" hides the suggestion; the warning stays.
    const distinct = await staff("POST", `/contacts/${b.id}/distinct`, {
      otherId: a.id,
    });
    assert.equal(distinct.status, 200);
    assert.equal(distinct.body.data.suggestions.length, 0);
    assert.equal(distinct.body.data.sharedNumber.count, 1);

    // History on the absorbed contact: a note, a consent and do-not-contact.
    await req("POST", `/contacts/${b.id}/notes`, { expectedRevision: 1, text: "Nota dua" });
    await req("POST", `/contacts/${b.id}/consents`, {
      expectedRevision: 2,
      channel: "whatsapp",
      purpose: "marketing",
      granted: false,
      source: "Kaunter",
      evidence: "Borang contoh",
    });
    await req("PUT", `/contacts/${b.id}/do-not-contact`, {
      expectedRevision: 3,
      enabled: true,
      reason: "Diminta",
    });
    const bNow = (await req("GET", `/contacts/${b.id}`)).body.data;

    const body = {
      survivorId: a.id,
      absorbedId: b.id,
      survivorRevision: a.revision,
      absorbedRevision: bNow.revision,
    };
    assert.equal((await staff("POST", "/contacts/merge", body)).status, 403);
    assert.equal(
      (await req("POST", "/contacts/merge", { ...body, absorbedRevision: 1 })).status,
      409,
    );
    const merged = await req("POST", "/contacts/merge", body);
    assert.equal(merged.status, 200);
    const s = (await req("GET", `/contacts/${a.id}`)).body.data;
    assert.equal(s.email, "dua@contoh.test");
    assert.equal(s.lead_status, "booked");
    assert.deepEqual(s.tags, ["lama", "baru"]);
    assert.equal(s.do_not_contact, true);
    assert.equal(s.phone_e164, "+60120000201");
    assert.ok(s.notes.items.some((n: { text: string }) => n.text === "Nota dua"));
    assert.ok(s.notes.items.some((n: { text: string }) => /Merged with contact "Contoh Dua"/.test(n.text)));
    assert.equal(s.consents.items.length, 1);
    // The absorbed contact is hidden everywhere and holds no number.
    assert.equal((await req("GET", `/contacts/${b.id}`)).status, 404);
    assert.ok(
      !(await req("GET", "/contacts")).body.data.items.some(
        (x: { id: string }) => x.id === b.id,
      ),
    );
    assert.equal(
      (await req("POST", `/contacts/${b.id}/export`, { expectedRevision: bNow.revision + 1 }))
        .status,
      404,
    );
    const hidden = (
      await h.cleanup.query("select phone_e164,merged_into from app.contact where id=$1", [b.id])
    ).rows[0];
    assert.equal(hidden.phone_e164, null);
    assert.equal(hidden.merged_into, a.id);
    const sLinks = (await req("GET", `/contacts/${a.id}/duplicates`)).body.data;
    assert.equal(sLinks.sharedNumber, null);
    assert.equal(sLinks.merges[0].absorbed_name, "Contoh Dua");
    assert.equal(sLinks.merges[0].undoable, true);
    // Merge audit carries ids only.
    const auditRow = (
      await h.cleanup.query(
        "select metadata from app.audit_log where org_id=$1 and action='contact.merged'",
        [h.orgA.id],
      )
    ).rows[0];
    assert.deepEqual(Object.keys(auditRow.metadata).sort(), ["absorbedId", "mergeId"]);

    // A note made after the merge stays on the survivor after the undo.
    await req("POST", `/contacts/${a.id}/notes`, { expectedRevision: s.revision, text: "Selepas" });
    const s2 = (await req("GET", `/contacts/${a.id}`)).body.data;
    assert.equal(
      (await staff("POST", `/contact-merges/${sLinks.merges[0].id}/undo`, { expectedRevision: s2.revision }))
        .status,
      403,
    );
    const undone = await req("POST", `/contact-merges/${sLinks.merges[0].id}/undo`, {
      expectedRevision: s2.revision,
    });
    assert.equal(undone.status, 200);
    const after = (await req("GET", `/contacts/${a.id}`)).body.data;
    const back = (await req("GET", `/contacts/${b.id}`)).body.data;
    assert.equal(back.phone_e164, "+60120000201");
    assert.equal(back.do_not_contact, true);
    assert.ok(back.notes.items.some((n: { text: string }) => n.text === "Nota dua"));
    assert.equal(back.consents.items.length, 1);
    assert.equal(after.email, null);
    assert.equal(after.lead_status, null);
    assert.deepEqual(after.tags, ["lama"]);
    assert.equal(after.consents.items.length, 0);
    assert.ok(after.notes.items.some((n: { text: string }) => n.text === "Selepas"));
    // Do-not-contact the merge turned on stays on, with a note saying so.
    assert.equal(after.do_not_contact, true);
    assert.ok(after.notes.items.some((n: { text: string }) => /Do not contact stays on/.test(n.text)));
    assert.equal(
      (await req("POST", `/contact-merges/${sLinks.merges[0].id}/undo`, { expectedRevision: after.revision }))
        .status,
      409,
    );
  } finally {
    await api.close();
    await h.close();
  }
});

test("CSV import previews, fills empty fields only, never turns do-not-contact off, and reads its own export", async () => {
  const h = await createHarness(),
    api = await createApiHarness(h);
  try {
    const { req, staff } = clients(h, api);
    const size = (
      await req("POST", "/contact-fields", { label: "Saiz", kind: "number" })
    ).body.data;
    const known = (
      await req("POST", "/contacts", {
        name: "Contoh Ada",
        phone: "+60120000301",
        preferredLanguage: "ms",
        email: "ada@contoh.test",
        tags: ["lama"],
      })
    ).body.data;
    await req("PUT", `/contacts/${known.id}/do-not-contact`, {
      expectedRevision: known.revision,
      enabled: true,
      reason: "Diminta",
    });
    const placeholder = (
      await req("POST", "/contacts", {
        name: "Caller +60120000303",
        phone: "+60120000303",
        preferredLanguage: "ms",
      })
    ).body.data;
    const rows = [
      // Matches by national form; email kept, tag added, DNC "no" ignored.
      { name: "Nama Lain", phone: "012-000 0301", email: "baru@contoh.test", tags: "baru; lama", doNotContact: "no", custom: { [size.id]: "42" } },
      { name: "Contoh Baharu", phone: "0120000302", leadStatus: "Perlu susulan", doNotContact: "ya" },
      { name: "Contoh Ganti", phone: "+60120000303" },
      { phone: "bukan nombor" },
      { email: "tiada@contoh.test" },
      { name: "Contoh Ulang", phone: "0120000302" },
      { name: "=1+2", phone: "" },
    ];
    assert.equal((await staff("POST", "/contacts/import/preview", { rows })).status, 403);
    const plan = (await req("POST", "/contacts/import/preview", { rows })).body.data;
    assert.deepEqual(
      plan.rows.map((r: { action: string; error: string | null }) => r.error ?? r.action),
      ["update", "create", "update", "INVALID_PHONE", "NAME_OR_PHONE_REQUIRED", "DUPLICATE_IN_FILE", "create"],
    );
    assert.deepEqual(plan.rows[0].fields, ["tags", "custom:" + size.id]);
    assert.deepEqual(plan.rows[2].fields, ["name"]);
    // Nothing is written by the preview.
    assert.equal((await req("GET", "/contacts")).body.data.items.length, 2);
    assert.equal(
      (await req("POST", "/contacts/import", { rows })).body.error.code,
      "PREVIEW_REQUIRED",
    );
    assert.equal(
      (await req("POST", "/contacts/import", { rows: rows.slice(1), hash: plan.hash })).status,
      409,
    );
    // Staff cannot write an import, even with an owner's valid preview hash.
    assert.equal(
      (await staff("POST", "/contacts/import", { rows, hash: plan.hash })).status,
      403,
    );
    const done = await req("POST", "/contacts/import", { rows, hash: plan.hash });
    assert.equal(done.status, 200);
    assert.deepEqual(done.body.data.counts, { create: 2, update: 2, skip: 0, error: 3 });
    const k = (await req("GET", `/contacts/${known.id}`)).body.data;
    assert.equal(k.name, "Contoh Ada");
    assert.equal(k.email, "ada@contoh.test");
    assert.deepEqual(k.tags, ["lama", "baru"]);
    assert.equal(k.do_not_contact, true);
    assert.deepEqual(k.custom, { [size.id]: 42 });
    assert.equal((await req("GET", `/contacts/${placeholder.id}`)).body.data.name, "Contoh Ganti");
    const list = (await req("GET", "/contacts?limit=100")).body.data.items;
    const fresh = list.find((x: { name: string }) => x.name === "Contoh Baharu");
    assert.equal(fresh.phone_e164, "+60120000302");
    assert.equal(fresh.lead_status, "follow_up");
    assert.equal(fresh.source, "import");
    assert.equal(fresh.do_not_contact, true);
    const audit = (
      await h.cleanup.query(
        "select metadata from app.audit_log where org_id=$1 and action='contact.imported'",
        [h.orgA.id],
      )
    ).rows[0].metadata;
    assert.deepEqual(audit, { create: 2, update: 2, skip: 0, error: 3 });

    // Export: staff refused; the file opens safely and imports back as no change.
    assert.equal(
      (await api.raw(h.staff, h.orgA.id, "GET", "/api/v1/contacts/export")).status,
      403,
    );
    const file = await api.raw(h.alice, h.orgA.id, "GET", "/api/v1/contacts/export");
    assert.equal(file.status, 200);
    assert.match(file.headers.get("content-type")!, /text\/csv/);
    const table = parseCsv(new TextDecoder().decode(file.bytes));
    const header = table[0];
    assert.deepEqual(header.slice(0, 8), [
      "Name", "Phone", "Email", "Tags", "Lead status", "Source", "Language", "Do not contact",
    ]);
    assert.ok(header.includes("Saiz"));
    const formula = table.find((r) => r[0].includes("1+2"))!;
    assert.equal(formula[0], "'=1+2");
    const col = (name: string) => header.indexOf(name);
    const again = table.slice(1).map((r) => ({
      name: r[col("Name")],
      phone: r[col("Phone")],
      email: r[col("Email")],
      tags: r[col("Tags")],
      leadStatus: r[col("Lead status")],
      source: r[col("Source")],
      preferredLanguage: r[col("Language")],
      doNotContact: r[col("Do not contact")],
      custom: r[col("Saiz")] ? { [size.id]: r[col("Saiz")] } : {},
    }));
    const replan = (await req("POST", "/contacts/import/preview", { rows: again })).body.data;
    assert.deepEqual(replan.counts, { create: 1, update: 0, skip: 3, error: 0 });
    // The one "create" is the contact without a phone: it never matches.
    assert.equal(replan.rows.find((r: { action: string }) => r.action === "create").name, "=1+2");
  } finally {
    await api.close();
    await h.close();
  }
});

test("PDPA export and deletion cover new fields, merged contacts and merge records", async () => {
  const h = await createHarness(),
    api = await createApiHarness(h);
  let engine: Engine | undefined;
  try {
    const { req } = clients(h, api);
    const pet = (await req("POST", "/contact-fields", { label: "Haiwan", kind: "text" })).body.data;
    const s = (
      await req("POST", "/contacts", {
        name: "Contoh Kekal",
        phone: "+60120000401",
        preferredLanguage: "en",
        tags: ["pdpa"],
        custom: { [pet.id]: "Kucing" },
      })
    ).body.data;
    const a = (
      await req("POST", "/contacts", {
        name: "Contoh Serap",
        phone: "+60120000499",
        preferredLanguage: "en",
        email: "serap@contoh.test",
      })
    ).body.data;
    await req("POST", `/contacts/${s.id}/distinct`, { otherId: a.id });
    const m = await req("POST", "/contacts/merge", {
      survivorId: s.id,
      absorbedId: a.id,
      survivorRevision: s.revision,
      absorbedRevision: a.revision,
    });
    assert.equal(m.status, 200);
    const cur = (await req("GET", `/contacts/${s.id}`)).body.data;
    const ex = (await req("POST", `/contacts/${s.id}/export`, { expectedRevision: cur.revision })).body.data;
    engine = await Engine.create(h.namespace);
    await engine.tick();
    const dl = (await req("GET", `/jobs/${ex.id}/download`)).body;
    assert.deepEqual(dl.contact.custom, { [pet.id]: "Kucing" });
    assert.deepEqual(dl.contact.tags, ["pdpa"]);
    assert.equal(dl.contact.email, "serap@contoh.test");
    assert.equal(dl.customFields[0].label, "Haiwan");
    assert.equal(dl.mergedContacts.length, 1);
    assert.equal(dl.mergedContacts[0].email, "serap@contoh.test");
    assert.equal(dl.merges[0].absorbed_phone, "+60120000499");

    const del = await req("POST", `/contacts/${s.id}/deletion`, { expectedRevision: cur.revision });
    assert.equal(del.status, 200);
    await engine.tick();
    await engine.tick();
    assert.equal((await req("GET", `/jobs/${del.body.data.id}`)).body.data.state, "completed");
    // Nothing this design adds or touches still holds the absorbed contact.
    for (const [sql, args] of [
      ["select count(*) from app.contact where org_id=$1 and (email=$2 or phone_e164=$3 or id=$4)", [h.orgA.id, "serap@contoh.test", "+60120000499", a.id]],
      ["select count(*) from app.contact_merge where org_id=$1", [h.orgA.id]],
      ["select count(*) from app.contact_distinct where org_id=$1", [h.orgA.id]],
      ["select count(*) from app.audit_log where org_id=$1 and (metadata::text like '%serap%' or metadata::text like '%0499%')", [h.orgA.id]],
      ["select count(*) from app.contact_note where org_id=$1 and text like '%Serap%'", [h.orgA.id]],
    ] as const)
      assert.equal((await h.cleanup.query(sql, [...args])).rows[0].count, "0", sql);
  } finally {
    await engine?.close();
    await api.close();
    await h.close();
  }
});

test("every contact_id column is handled by merge (or is the privacy job)", async () => {
  const h = await createHarness();
  try {
    const columns = (
      await h.cleanup.query(
        "select table_name from information_schema.columns where table_schema='app' and column_name='contact_id' order by 1",
      )
    ).rows.map((r) => r.table_name);
    const merged = (
      await h.cleanup.query("select app_private.contact_merge_tables() as t")
    ).rows[0].t;
    assert.deepEqual(
      columns,
      [...merged, "privacy_job"].sort(),
      "a table points at a contact: add it to app_private.contact_merge_tables() and the PDPA export, or explain why not",
    );
  } finally {
    await h.close();
  }
});
