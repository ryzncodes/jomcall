// The agent page's "Add from a document" (2026-12-03): an import session of
// kind 'import', apart from guided setup's session, served under
// /agents/:id/import with the setup commands minus answers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPhase2Harness } from "../helpers/phase2.ts";

async function fixture() {
  const f = await createPhase2Harness();
  const agentId = f.h.orgA.agentId;
  const org = f.h.orgA.id;
  const imp = `/agents/${agentId}/import`;
  const setup = `/agents/${agentId}/setup`;
  const q = (sql: string, args: unknown[] = []) => f.h.cleanup.query(sql, args);
  const view = async (path: string) => (await f.req("GET", path)).body.data;
  const agentRow = async () =>
    (await q("select packs from app.agent where id=$1", [agentId])).rows[0];
  return { f, agentId, org, imp, setup, q, view, agentRow };
}

test("startImport opens an import session with no questions, apart from setup's session", async () => {
  const x = await fixture();
  try {
    assert.equal((await x.view(x.imp)).session, null);
    const r = await x.f.req("POST", x.imp, {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = r.body.data;
    assert.equal(s.session.state, "open");
    assert.deepEqual(s.questions, []);
    assert.equal(s.finish, false);
    // Starting again returns the same open session.
    const again = await x.f.req("POST", x.imp, {});
    assert.equal(again.body.data.session.id, s.session.id);
    // Guided setup does not see it, and can open its own beside it.
    assert.equal((await x.view(x.setup)).session, null);
    const st = await x.f.req("POST", x.setup, {
      mainPack: "appointment",
      extraPacks: [],
    });
    assert.equal(st.status, 200, JSON.stringify(st.body));
    assert.notEqual(st.body.data.session.id, s.session.id);
    assert.equal((await x.view(x.imp)).session.id, s.session.id);
    const kinds = (
      await x.q(
        "select kind from app.setup_session where org_id=$1 and state='open' order by kind",
        [x.org],
      )
    ).rows.map((r: any) => r.kind);
    assert.deepEqual(kinds, ["import", "setup"]);
    // Answers are not served for an import; a body on start is refused.
    const ans = await x.f.req("PUT", `${x.imp}/answers/fact:appointment:x`, {
      expectedRevision: s.session.revision,
      answer: { kind: "fact", text: "x" },
    });
    assert.equal(ans.status, 404);
    assert.equal((await x.f.req("POST", x.imp, { mainPack: "order" })).status, 422);
  } finally {
    await x.f.close();
  }
});

test("applying an import adds its prices, merges no packs, closes only the import session and leaves first-run alone", async () => {
  const x = await fixture();
  try {
    const before = (await x.agentRow()).packs;
    const s = (await x.f.req("POST", x.imp, {})).body.data;
    const sessionId = s.session.id as string;
    const upload = (
      await x.q(
        "insert into app.setup_upload(org_id,session_id,kind,name,mime,bytes,state) values($1,$2,'text','harga.txt','text/plain',10,'done') returning id",
        [x.org, sessionId],
      )
    ).rows[0].id as string;
    await x.q(
      "insert into app.setup_item(org_id,session_id,kind,key,payload,source) values($1,$2,'catalogue_row',$3,$4,'import')",
      [
        x.org,
        sessionId,
        `${upload}:0`,
        JSON.stringify({
          uploadId: upload,
          item: "Cuci aircond",
          variant: "",
          priceSen: 8000,
          unit: "",
          notes: "",
        }),
      ],
    );
    await x.q("update app.setup_session set revision=revision+1 where id=$1", [sessionId]);
    const v = await x.view(x.imp);
    assert.equal(v.items.length, 1);
    const r = await x.f.req("POST", `${x.imp}/apply`, {
      expectedRevision: v.session.revision,
      replace: [],
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const rows = (
      await x.q(
        "select item,price_sen::int as price from app.catalogue_row where org_id=$1 and agent_id=$2",
        [x.org, x.agentId],
      )
    ).rows;
    assert.deepEqual(rows, [{ item: "Cuci aircond", price: 8000 }]);
    assert.deepEqual((await x.agentRow()).packs, before);
    assert.equal((await x.view(x.imp)).session, null);
    const st = (
      await x.q("select state,kind from app.setup_session where id=$1", [sessionId])
    ).rows[0];
    assert.deepEqual(st, { state: "applied", kind: "import" });
    // Guided setup still shows no finish page for an applied import.
    const setupView = await x.view(x.setup);
    assert.equal(setupView.session, null);
    assert.equal(setupView.finish, false);
  } finally {
    await x.f.close();
  }
});

test("an import's facts become the agent's facts; staff are refused and another tenant sees 404", async () => {
  const x = await fixture();
  try {
    const s = (await x.f.req("POST", x.imp, {})).body.data;
    const sessionId = s.session.id as string;
    const packId = s.session.mainPack as string;
    const packs = (await x.f.req("GET", "/packs")).body.data;
    const fieldKey = packs.find((p: any) => p.id === packId).facts[0].key as string;
    await x.q(
      "insert into app.setup_item(org_id,session_id,kind,key,payload,source) values($1,$2,'fact',$3,$4,'import')",
      [
        x.org,
        sessionId,
        fieldKey,
        JSON.stringify({ packId, fieldKey, title: "Dari dokumen", value: "Dari senarai harga", language: "mixed" }),
      ],
    );
    await x.q("update app.setup_session set revision=revision+1 where id=$1", [sessionId]);
    const v = await x.view(x.imp);
    // Staff: refused on read, start and apply.
    const staff = (method: string, p: string, body?: unknown) =>
      x.f.api.request(x.f.h.staff, x.org, method, "/api/v1" + p, body);
    for (const r of [
      await staff("GET", x.imp),
      await staff("POST", x.imp, {}),
      await staff("POST", `${x.imp}/apply`, { expectedRevision: v.session.revision, replace: [] }),
    ])
      assert.equal(r.status, 403);
    // Another tenant cannot see this agent's import.
    const other = await x.f.api.request(x.f.h.bob, x.f.h.orgB.id, "GET", "/api/v1" + x.imp);
    assert.equal(other.status, 404);
    const r = await x.f.req("POST", `${x.imp}/apply`, {
      expectedRevision: v.session.revision,
      replace: [],
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.applied, 1);
    const facts = (
      await x.q(
        "select pack_id,field_key,value from app.knowledge_fact where org_id=$1 and agent_id=$2 and field_key=$3",
        [x.org, x.agentId, fieldKey],
      )
    ).rows;
    assert.equal(facts.length, 1);
    assert.equal(facts[0].pack_id, packId);
  } finally {
    await x.f.close();
  }
});
