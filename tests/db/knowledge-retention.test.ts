// Gap ask retention and the catalogue score floor (2026-12-03,
// migration 20261203100000_knowledge_retention.sql). Local database only;
// fake names. The floor is changed only inside a transaction that is rolled
// back, so other tests sharing the database never see it.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createPhase2Harness } from "../helpers/phase2.ts";

const settings = {
  name: "Kedai Contoh",
  languages: ["ms", "en"],
  manglish: true,
  greeting: "Hai.",
  instructions: "",
  aiDisclosure: "Saya pembantu AI.",
  recordingEnabled: false,
  recordingDisclosure: "",
  voicePreference: "",
};

async function publishedSet() {
  const f = await createPhase2Harness();
  const path = `/agents/${f.h.orgA.agentId}`;
  const draft = (await f.req("GET", `${path}/draft`)).body.data;
  const put = await f.req("PUT", `${path}/draft`, { expectedRevision: draft.revision, settings });
  assert.equal(put.status, 200);
  const cat = await f.req("POST", `${path}/catalogue`, {
    expectedAgentRevision: put.body.data.revision,
    status: "confirmed",
    rows: [{ item: "Servis biasa 1.0HP", aliases: ["servis aircond"], priceSen: 8000, stockNote: "", attributes: {} }],
  });
  assert.equal(cat.status, 200, JSON.stringify(cat.body));
  const rev = (await f.req("GET", `${path}/draft`)).body.data.revision;
  const pub = await f.req("POST", `${path}/publish`, { expectedRevision: rev });
  assert.equal(pub.status, 200, JSON.stringify(pub.body));
  const setId = (
    await f.h.cleanup.query(
      "select v.snapshot->'catalogue'->>'setId' as id from app.agent_version v where v.agent_id=$1 order by sequence desc limit 1",
      [f.h.orgA.agentId],
    )
  ).rows[0].id as string;
  return { f, setId };
}

test("a lookup records its best score, also when the floor hides every row", async () => {
  const { f, setId } = await publishedSet();
  const c = await f.h.cleanup.connect();
  try {
    await c.query("begin");
    const lookup = async (item: string) =>
      (
        await c.query("select app_private.knowledge_lookup($1,$2,'catalogue',$3) as v", [
          f.h.orgA.id,
          setId,
          JSON.stringify({ item, code: "", fits: "" }),
        ])
      ).rows[0].v as { item: string; score: number }[];
    const hit = await lookup("servis biasa");
    assert.equal(hit.length, 1);
    await c.query("update app.knowledge_setting set catalogue_floor=0.95");
    const none = await lookup("sevis biaza");
    assert.equal(none.length, 0);
    const stats = (
      await c.query("select top_score,floor,returned from app.catalogue_lookup_stat where org_id=$1 order by id", [f.h.orgA.id])
    ).rows;
    assert.equal(stats.length, 2);
    assert.equal(stats[0].returned, 1);
    assert.ok(Math.abs(stats[0].floor - 0.3) < 1e-6);
    assert.equal(stats[1].returned, 0);
    assert.ok(stats[1].top_score > 0 && stats[1].top_score < 0.95);
    // The report sees both lookups; no text is stored anywhere.
    const cols = (
      await c.query("select column_name from information_schema.columns where table_schema='app' and table_name='catalogue_lookup_stat' order by 1")
    ).rows.map((r) => r.column_name);
    assert.deepEqual(cols, ["floor", "id", "looked_at", "org_id", "returned", "top_score"]);
    const report = (await c.query("select sum(lookups)::int as n from app_private.catalogue_score_report(1)")).rows[0].n;
    assert.ok(report >= 2);
  } finally {
    await c.query("rollback");
    c.release();
    await f.close();
  }
});

test("retention deletes old asks (and the gap with its last ask) and old scores; recent ones stay", async () => {
  const { f } = await publishedSet();
  try {
    const key = (s: string) => createHash("sha256").update(s).digest("hex");
    const gap = async (q: string, daysAgo: number[]) => {
      const g = (
        await f.h.cleanup.query(
          "insert into app.knowledge_gap(org_id,agent_id,question_key,ask_count)values($1,$2,$3,$4) returning id",
          [f.h.orgA.id, f.h.orgA.agentId, key(q + Math.random()), daysAgo.length],
        )
      ).rows[0].id as string;
      for (const d of daysAgo)
        await f.h.cleanup.query(
          "insert into app.knowledge_gap_ask(org_id,gap_id,question,language,channel,asked_at)values($1,$2,$3,'ms','text',now()-make_interval(days=>$4))",
          [f.h.orgA.id, g, q, d],
        );
      return g;
    };
    const old = await gap("Ada parking?", [200, 190]);
    const mixed = await gap("Buka hari Ahad?", [200, 3]);
    await f.h.cleanup.query(
      "insert into app.catalogue_lookup_stat(org_id,top_score,floor,returned,looked_at)values($1,0.5,0.3,1,now()-interval '100 days'),($1,0.5,0.3,1,now())",
      [f.h.orgA.id],
    );
    const r = (await f.h.cleanup.query("select app_private.knowledge_retention() as v")).rows[0].v;
    assert.ok(r.asks >= 3);
    assert.ok(r.stats >= 1);
    const left = (
      await f.h.cleanup.query("select g.id,(select count(*)::int from app.knowledge_gap_ask a where a.gap_id=g.id) n from app.knowledge_gap g where g.id=any($1)", [[old, mixed]])
    ).rows;
    assert.deepEqual(left, [{ id: mixed, n: 1 }]);
    const stats = (await f.h.cleanup.query("select count(*)::int n from app.catalogue_lookup_stat where org_id=$1", [f.h.orgA.id])).rows[0].n;
    assert.equal(stats, 1);
  } finally {
    await f.close();
  }
});

test("the agent login may run the sweep but not read the setting or the scores; the web login neither", async () => {
  const { f } = await publishedSet();
  try {
    const can = (
      await f.h.cleanup.query(
        `select has_function_privilege('jomcall_agent','app_private.knowledge_retention()','execute') a,
          has_function_privilege('jomcall_app','app_private.knowledge_retention()','execute') b,
          has_function_privilege('jomcall_agent','app_private.catalogue_score_report(int)','execute') c,
          has_table_privilege('jomcall_app','app.catalogue_lookup_stat','select') d,
          has_table_privilege('jomcall_agent','app.knowledge_setting','select') e`,
      )
    ).rows[0];
    assert.deepEqual(can, { a: true, b: false, c: false, d: false, e: false });
  } finally {
    await f.close();
  }
});
