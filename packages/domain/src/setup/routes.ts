// Guided setup commands: staged answers in app.setup_session / app.setup_item.
// Every command but applySetup leaves facts, schedules and settings alone;
// applySetup writes the confirmed items in one transaction and never
// publishes. Owners and admins only.
import type { PoolClient } from "pg";
import { z } from "zod";
import {
  AppError,
  uuid,
  type TenantContext,
} from "../../../contracts/src/index.ts";
import {
  setupAnswerInput,
  setupApplyInput,
  setupCataloguePayload,
  setupFactPayload,
  setupItemInput,
  setupSchedulePayload,
  setupSettingsPayload,
  setupStart,
  type Setup,
  type SetupApplyResult,
} from "../../../contracts/src/setup.ts";
import { LIMITS, factInput } from "../../../contracts/src/knowledge.ts";
import { audit, command } from "../../../db/src/receipts.ts";
import { manager } from "../authorization.ts";
import { insertCatalogueRows, savePackFact } from "../knowledge/routes.ts";
import { enforceCoreLimits, jsonbOrder } from "../knowledge/snapshot.ts";
import { catalogueSearchText } from "../knowledge/text.ts";
import {
  planRows,
  stagedRow,
  type ExistingRow,
  type RowPlan,
  type StagedInput,
} from "./rows.ts";
import { writeSchedule } from "../workspace.ts";
import { basePack, packById, packIds } from "../packs/index.ts";
import { listUploads, readerReady } from "./uploads.ts";
import {
  factKeyOf,
  missingFacts,
  questionById,
  setupQuestions,
  type SetupQuestion,
  OFFERED_FACTS,
} from "./questions.ts";

const itemColumns = "id,kind,key,payload,source,needs_check,check_reason,state";
// Items with the upload a price row came from (alias i, upload u). Price rows
// come after the other kinds, in document order: upload creation time, then
// the row number after ":" in the key (as a number, so 10 follows 9). The
// view then moves flagged rows first.
const itemsFrom = `app.setup_item i left join app.setup_upload u on i.kind='catalogue_row' and u.org_id=i.org_id
  and u.id=substring(i.payload->>'uploadId' from '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')::uuid`;
const itemOrder = `(i.kind='catalogue_row'),u.created_at nulls last,
  (substring(i.key from ':([0-9]{1,9})$'))::int nulls last,i.created_at,i.id`;
const itemSelect = itemColumns
  .split(",")
  .map((c) => "i." + c)
  .join(",");
// Editable parts of a staged price row: uploadId stays as stored.
const catalogueEdit = setupCataloguePayload
  .omit({ uploadId: true })
  .partial()
  .strict();
// Editable parts of a staged fact: uploadId stays as stored, as for a row.
const factEdit = setupFactPayload.omit({ uploadId: true });
// The stored shape after an edit; rows written in tests may lack uploadId.
const catalogueStored = setupCataloguePayload.partial({ uploadId: true });
// The staging slot a question fills: a fact key, "schedule" or "settings".
const questionSlot = (q: SetupQuestion) =>
  q.kind === "hours"
    ? "schedule"
    : q.kind === "first_words"
      ? "settings"
      : factKeyOf(q)!;
// An item belongs to a question when it fills the same slot and, for a fact,
// under the same pack. A removed item of a dropped pack does not hide a new
// pack's question on the same key.
type ItemLike = { kind: string; key: string; payload: unknown };
const owns = (q: SetupQuestion, i: ItemLike) =>
  q.kind === "hours"
    ? i.kind === "schedule"
    : q.kind === "first_words"
      ? i.kind === "settings"
      : i.kind === "fact" &&
        i.key === factKeyOf(q) &&
        (i.payload as { packId?: unknown } | null)?.packId ===
          q.id.split(":")[0];
// A frozen fact question belongs to the pack in its id; hours and first words
// belong to no pack. Questions of a pack that is no longer active never show.
const packActive = (q: SetupQuestion, active: string[]) =>
  q.kind !== "fact" || active.includes(q.id.split(":")[0]!);
// A flagged answer read from a document that the owner has not confirmed:
// apply skips it, so it fills nothing, answers no question and leaves its
// fact under "still missing" until the owner answers or confirms it.
const unchecked = (i: {
  kind: string;
  state: string;
  needsCheck?: boolean;
  needs_check?: boolean;
}) =>
  i.kind !== "catalogue_row" &&
  i.state === "pending" &&
  (i.needsCheck ?? i.needs_check) === true;
const bytes = (v: unknown) =>
  new TextEncoder().encode(JSON.stringify(v)).length;
// Whether applySetup could write this item: the same parse apply runs. A
// price row is complete with a name and a price; saveSetupItem asks that only
// of confirmed rows, since a pending row without a price is skipped, not
// failed.
function complete(kind: string, payload: unknown): boolean {
  const p = (payload ?? {}) as Record<string, unknown>;
  if (kind === "catalogue_row")
    return (
      catalogueStored.safeParse(p).success && typeof p.priceSen === "number"
    );
  if (kind === "fact")
    return (
      typeof p.packId === "string" &&
      typeof p.fieldKey === "string" &&
      (typeof p.value === "string" ? !!p.value.trim() : p.value != null) &&
      factInput.safeParse({
        expectedAgentRevision: 1,
        packId: p.packId,
        fieldKey: p.fieldKey,
        title: p.title,
        value: p.value,
        language: p.language,
      }).success
    );
  if (kind === "schedule") return setupSchedulePayload.safeParse(p).success;
  if (kind === "settings") return setupSettingsPayload.safeParse(p).success;
  return true;
}

export async function setupRoute(
  tx: PoolClient,
  ctx: TenantContext,
  method: string,
  path: string,
  body: unknown,
  key: string,
) {
  const m = path.match(
    /^\/agents\/([^/]+)\/(?:setup|import)(?:\/(answers|items)\/([^/]+)|\/(apply))?$/,
  );
  if (!m) return;
  // "import": the agent page's "Add from a document" session (its own kind,
  // one open per agent): no interview, no packs merged at apply.
  const kind: "setup" | "import" = path.split("/")[3] === "import" ? "import" : "setup";
  if (kind === "import" && m[2] === "answers") return;
  const isApply = !!m[4];
  const isRoot = !m[2] && !isApply;
  const ok =
    (isRoot && ["GET", "POST"].includes(method)) ||
    (isApply && method === "POST") ||
    (!isRoot && !isApply && method === "PUT");
  if (!ok) return;
  manager(ctx);
  const agentId = uuid.parse(m[1]);
  const child =
    m[2] === "items"
      ? uuid.parse(m[3])
      : m[3]
        ? decodeURIComponent(m[3])
        : null;

  const agent = async () => {
    const row = (
      await tx.query(
        "select id,draft,revision,location_id,packs from app.agent where org_id=$1 and id=$2 for update",
        [ctx.orgId, agentId],
      )
    ).rows[0];
    if (!row) throw new AppError("NOT_FOUND", 404);
    return row;
  };
  const openSession = async (lock = false) =>
    (
      await tx.query(
        `select * from app.setup_session where org_id=$1 and agent_id=$2 and kind=$3 and state='open'${lock ? " for update" : ""}`,
        [ctx.orgId, agentId, kind],
      )
    ).rows[0] as
      | {
          id: string;
          main_pack: string;
          extra_packs: string[];
          question_ids: string[];
          state: "open" | "applied";
          revision: number;
        }
      | undefined;

  // The agent's confirmed catalogue rows a set of staged price rows could
  // match, oldest first, in one query. planRows decides the matches (same
  // rowKey as the item or an alias); this query only narrows the rows read.
  // A match has the same whole-name lookup key (normaliseCode), which
  // lookup_keys holds when it is at most 60 UTF-16 units and was not cut by
  // the 40-key limit, so the query reads rows sharing one of those keys plus
  // rows with 40 keys. When any staged name is long (key over 40 code
  // points, or a lookup key over 60 units or empty), it reads every confirmed
  // row of the agent instead (at most 10,000). Rows of other agents and
  // organizations are never read.
  const existingFor = async (rows: StagedInput[]): Promise<ExistingRow[]> => {
    const read = rows.map((r) => stagedRow(r.payload)).filter((r) => r.key);
    if (!read.length) return [];
    const all = read.some(
      (r) => [...r.key].length > 40 || !r.code || r.code.length > 60,
    );
    const codes = [...new Set(read.map((r) => r.code))];
    return (
      await tx.query(
        `select id,item,aliases,price_sen,attributes from app.catalogue_row
         where org_id=$1 and agent_id=$2 and status='confirmed'
          and ($4 or lookup_keys && $3::text[] or cardinality(lookup_keys) >= 40)
         order by created_at,id`,
        [ctx.orgId, agentId, codes, all],
      )
    ).rows.map((f) => ({
      id: f.id,
      item: f.item,
      aliases: f.aliases,
      priceSen: f.price_sen === null ? null : Number(f.price_sen),
      attributes: f.attributes,
    }));
  };
  const asStaged = (r: {
    id: string;
    state: string;
    needs_check: boolean;
    payload: unknown;
  }): StagedInput => ({
    id: r.id,
    state: r.state,
    needsCheck: r.needs_check,
    payload: r.payload,
  });

  // What an item would replace: the confirmed value already on the agent, or
  // undefined when the target is empty. The review page's conflicts and
  // applySetup's "kept unless named in replace" both read this. Price rows
  // go through planRows instead, in one query for all of them.
  const currentFor = async (i: {
    kind: string;
    key: string;
    payload: unknown;
  }): Promise<unknown> => {
    if (i.kind === "fact") {
      const packId = (i.payload as { packId?: unknown } | null)?.packId;
      const hit = (
        await tx.query(
          "select value from app.knowledge_fact where org_id=$1 and agent_id=$2 and status='confirmed' and field_key=$3 and ($4::text is null or pack_id=$4) limit 1",
          [ctx.orgId, agentId, i.key, typeof packId === "string" ? packId : null],
        )
      ).rows[0];
      return hit ? hit.value : undefined;
    }
    if (i.kind === "schedule") {
      // The agent's own location, as saved by the schedule screen. A fresh
      // workspace has no row, or seven empty days: no conflict.
      const hit = (
        await tx.query(
          `select s.timezone,s.weekdays from app.agent a join app.location_schedule s on s.org_id=a.org_id and s.location_id=a.location_id
           where a.org_id=$1 and a.id=$2`,
          [ctx.orgId, agentId],
        )
      ).rows[0];
      return hit && (hit.weekdays as unknown[][]).some((d) => d.length)
        ? { timezone: hit.timezone, weekdays: hit.weekdays }
        : undefined;
    }
    if (i.kind === "settings") {
      const draft = (
        await tx.query("select draft from app.agent where org_id=$1 and id=$2", [
          ctx.orgId,
          agentId,
        ])
      ).rows[0]?.draft as { greeting?: string; aiDisclosure?: string } | undefined;
      return draft?.greeting?.trim() || draft?.aiDisclosure?.trim()
        ? { greeting: draft.greeting ?? "", aiDisclosure: draft.aiDisclosure ?? "" }
        : undefined;
    }
    return undefined;
  };

  // What the agent already holds, so the interview does not ask it again:
  // confirmed fact keys, "schedule" when the location has saved hours (as
  // currentFor reads them) and "settings" when the draft has both a greeting
  // and an AI introduction. Freezing the list and a pack change both use it.
  const savedSlots = async () => {
    const out = new Set<string>(
      (
        await tx.query(
          "select field_key from app.knowledge_fact where org_id=$1 and agent_id=$2 and status='confirmed' and field_key is not null",
          [ctx.orgId, agentId],
        )
      ).rows.map((r) => r.field_key as string),
    );
    if (
      (await currentFor({ kind: "schedule", key: "schedule", payload: null })) !==
      undefined
    )
      out.add("schedule");
    const draft = (
      await tx.query("select draft from app.agent where org_id=$1 and id=$2", [
        ctx.orgId,
        agentId,
      ])
    ).rows[0]?.draft as { greeting?: unknown; aiDisclosure?: unknown } | undefined;
    const said = (v: unknown) => typeof v === "string" && !!v.trim();
    if (said(draft?.greeting) && said(draft?.aiDisclosure)) out.add("settings");
    return out;
  };

  // The one state the whole interview reads: items, the questions still to
  // ask, required facts still missing, and staged values that would replace
  // something already confirmed on the agent.
  // Finish: no open session, the most recent session was applied, and it
  // was applied after the published version (or nothing is published).
  const finished = async () =>
    !!(
      await tx.query(
        `select 1 from (select state,updated_at from app.setup_session where org_id=$1 and agent_id=$2 and kind='setup' order by created_at desc,id desc limit 1) s
         join app.agent a on a.org_id=$1 and a.id=$2
         left join app.agent_version v on v.org_id=a.org_id and v.agent_id=a.id and v.id=a.published_version_id
         where s.state='applied' and (a.published_version_id is null or s.updated_at>v.created_at)`,
        [ctx.orgId, agentId],
      )
    ).rowCount;
  const view = async (): Promise<Setup> => {
    const session = await openSession();
    if (!session)
      return {
        session: null,
        items: [],
        questions: [],
        missing: [],
        conflicts: [],
        finish: kind === "setup" && (await finished()),
        uploads: [],
        reader: readerReady() ? "ready" : "off",
        rows: {
          total: 0,
          flagged: 0,
          noPrice: 0,
          willWrite: 0,
          duplicates: 0,
          conflicts: 0,
        },
      };
    const rows = (
      await tx.query(
        `select ${itemSelect} from ${itemsFrom} where i.org_id=$1 and i.session_id=$2 order by ${itemOrder}`,
        [ctx.orgId, session.id],
      )
    ).rows;
    // The same plan apply runs, with replace unknown: every match is kept.
    const liveRows = rows
      .filter(
        (r) =>
          r.kind === "catalogue_row" &&
          ["pending", "confirmed"].includes(r.state),
      )
      .map(asStaged);
    const planned = planRows(
      liveRows,
      await existingFor(liveRows),
      new Set(),
    );
    const planOf = new Map(planned.plans.map((x) => [x.id, x]));
    const position = new Map(liveRows.map((x, k) => [x.id, k]));
    const items: Setup["items"] = rows.map((r) => {
      const plan = planOf.get(r.id);
      return {
        id: r.id,
        kind: r.kind,
        key: r.key,
        payload: r.payload,
        source: r.source,
        needsCheck: r.needs_check,
        checkReason: r.check_reason,
        state: r.state,
        ...(plan
          ? { outcome: plan.outcome, position: position.get(r.id)! }
          : {}),
        ...(plan?.duplicateOf ? { duplicateOf: plan.duplicateOf } : {}),
        ...(plan?.target
          ? {
              current: {
                id: plan.target.id,
                item: plan.target.item,
                priceSen: plan.target.priceSen,
              },
            }
          : {}),
      };
    });
    // Flagged price rows first; otherwise document order (a stable sort).
    const band = (i: Setup["items"][number]) =>
      i.kind !== "catalogue_row" ? 0 : i.needsCheck ? 1 : 2;
    items.sort((a, b) => band(a) - band(b));
    const live = items.filter((i) => i.state !== "removed");
    // What counts as answered: live items, minus unconfirmed flagged ones.
    const answered = live.filter((i) => !unchecked(i));
    const confirmed = (
      await tx.query(
        "select field_key from app.knowledge_fact where org_id=$1 and agent_id=$2 and status='confirmed' and field_key is not null",
        [ctx.orgId, agentId],
      )
    ).rows.map((r) => r.field_key as string);
    const slot = (i: { kind: string; key: string }) =>
      i.kind === "fact" ? i.key : i.kind === "catalogue_row" ? null : i.kind;
    // Missing: only live items count as filled.
    const filled = new Set<string>(confirmed);
    for (const i of answered) if (slot(i)) filled.add(slot(i)!);
    // A question can name several facts but stores one; every fact in the
    // fills of an answered frozen question counts as covered.
    const covered = new Set<string>(filled);
    for (const id of session.question_ids) {
      const q = questionById(id);
      if (q && answered.some((i) => owns(q, i)))
        for (const f of q.fills)
          if (f.startsWith("facts.")) covered.add(f.slice("facts.".length));
    }
    // Hours live in the schedule, not in the opening_hours fact.
    if (
      answered.some((i) => i.kind === "schedule") ||
      (await currentFor({ kind: "schedule", key: "schedule", payload: null })) !==
        undefined
    )
      covered.add("opening_hours");
    const input = {
      mainPack: session.main_pack,
      extraPacks: session.extra_packs,
      filled,
    };
    // A fact key shared by two active packs is listed as missing once, under
    // the pack of its staged item (any state), else of its frozen question,
    // so "Add now" writes the same row under the same pack.
    const active = [basePack, session.main_pack, ...session.extra_packs];
    const prefer = new Map<string, string>();
    for (const id of session.question_ids) {
      const q = questionById(id);
      const k = q?.kind === "fact" ? factKeyOf(q) : null;
      const p = id.split(":")[0]!;
      if (k && active.includes(p)) prefer.set(k, p);
    }
    for (const i of items) {
      const p = (i.payload as { packId?: unknown } | null)?.packId;
      if (i.kind === "fact" && typeof p === "string" && active.includes(p))
        prefer.set(i.key, p);
    }

    const conflicts: Setup["conflicts"] = [];
    const pending = items.filter((i) =>
      ["pending", "confirmed"].includes(i.state),
    );
    for (const i of pending) {
      // A price row is a conflict only when apply would keep the current
      // row; rows skipped anyway (flagged, no price) are left out.
      const current =
        i.kind === "catalogue_row"
          ? i.outcome === "conflict"
            ? i.current
            : undefined
          : await currentFor(i);
      if (current !== undefined) conflicts.push({ itemId: i.id, current });
    }
    return {
      session: {
        id: session.id,
        mainPack: session.main_pack,
        extraPacks: session.extra_packs,
        state: session.state,
        revision: session.revision,
      },
      items,
      // The frozen list, minus every question that has an item in any state
      // (answered, skipped or applied), except an unconfirmed flagged one.
      questions: session.question_ids
        .map((id) => questionById(id))
        .filter(
          (q): q is SetupQuestion =>
            !!q &&
            packActive(q, active) &&
            !items.some((i) => owns(q, i) && !unchecked(i)),
        ),
      missing: missingFacts({ ...input, filled: covered, prefer }),
      conflicts,
      finish: false,
      uploads: await listUploads(tx, ctx.orgId, session.id),
      reader: readerReady() ? "ready" : "off",
      rows: planned.totals,
    };
  };
  const bump = async (sessionId: string) => {
    await tx.query(
      "update app.setup_session set revision=revision+1,updated_at=now() where id=$1",
      [sessionId],
    );
  };
  const lockedSession = async (expected: number) => {
    const s = await openSession(true);
    if (!s) {
      // Applied in another tab: a conflict, so the screen reloads the view.
      const applied = await tx.query(
        "select 1 from app.setup_session where org_id=$1 and agent_id=$2 and kind=$3 and state='applied' limit 1",
        [ctx.orgId, agentId, kind],
      );
      if (applied.rowCount) throw new AppError("CONFLICT", 409);
      throw new AppError("NOT_FOUND", 404);
    }
    if (s.revision !== expected) throw new AppError("CONFLICT", 409);
    return s;
  };

  if (method === "GET") {
    const known = await tx.query(
      "select 1 from app.agent where org_id=$1 and id=$2",
      [ctx.orgId, agentId],
    );
    if (!known.rowCount) throw new AppError("NOT_FOUND", 404);
    return view();
  }

  if (isRoot && kind === "import") {
    // Open (or reuse) the import session. Its packs are the agent's own, so
    // the reader fills the same facts the agent already uses and new prices
    // land under the agent's main pack; nothing is frozen to ask.
    z.object({}).strict().parse(body ?? {});
    return command(tx, ctx, key, "setup.import_start", { agentId }, async () => {
      const a = await agent();
      if (!(await openSession(true))) {
        const packs = (a.packs as string[]).filter((p) => packIds.includes(p) && p !== basePack);
        await tx.query(
          "insert into app.setup_session(org_id,agent_id,kind,main_pack,extra_packs,question_ids,created_by) values($1,$2,'import',$3,$4,'{}',$5)",
          [ctx.orgId, agentId, packs[0] ?? basePack, packs.slice(1, 9), ctx.identity.userId],
        );
      }
      return { ref: { id: agentId }, data: await view() };
    }, view);
  }

  if (isRoot) {
    const v = setupStart.parse(body);
    for (const p of [v.mainPack, ...v.extraPacks])
      if (!packIds.includes(p)) throw new AppError("UNKNOWN_PACK", 422);
    if (
      new Set(v.extraPacks).size !== v.extraPacks.length ||
      v.extraPacks.includes(v.mainPack)
    )
      throw new AppError("DUPLICATE_PACK", 422);
    return command(
      tx,
      ctx,
      key,
      "setup.start",
      { agentId, ...v },
      async () => {
        await agent();
        const open = await openSession(true);
        const saved = await savedSlots();
        const freeze = () =>
          setupQuestions({
            mainPack: v.mainPack,
            extraPacks: v.extraPacks,
            filled: new Set(saved),
          }).map((q) => q.id);
        if (!open) {
          // Freeze the interview once, in order.
          const ids = freeze();
          await tx.query(
            "insert into app.setup_session(org_id,agent_id,main_pack,extra_packs,question_ids,created_by) values($1,$2,$3,$4,$5,$6)",
            [
              ctx.orgId,
              agentId,
              v.mainPack,
              v.extraPacks,
              ids,
              ctx.identity.userId,
            ],
          );
        } else if (
          open.main_pack !== v.mainPack ||
          [...open.extra_packs].sort().join() !==
            [...v.extraPacks].sort().join()
        ) {
          const items = (
            await tx.query(
              "select id,kind,key,payload,state,needs_check from app.setup_item where org_id=$1 and session_id=$2",
              [ctx.orgId, open.id],
            )
          ).rows;
          const active = [basePack, v.mainPack, ...v.extraPacks];
          // Facts of a pack that is no longer active are dropped.
          const dropped = new Set<string>();
          for (const i of items)
            if (
              i.kind === "fact" &&
              i.state !== "applied" &&
              !active.includes(i.payload?.packId)
            ) {
              dropped.add(i.id);
              await tx.query(
                "update app.setup_item set state='removed',updated_at=now() where id=$1",
                [i.id],
              );
            }
          const filled = new Set<string>(saved);
          for (const i of items) {
            if (dropped.has(i.id) || i.kind === "catalogue_row" || unchecked(i))
              continue;
            filled.add(i.kind === "fact" ? i.key : i.kind);
          }
          // Keep every id that already has an item, then fill the rest of
          // the 8 slots for the new packs.
          const kept = open.question_ids.filter((id) => {
            const q = questionById(id);
            return (
              q &&
              packActive(q, active) &&
              items.some((i) => owns(q, i) && !unchecked(i))
            );
          });
          const fresh = setupQuestions({
            mainPack: v.mainPack,
            extraPacks: v.extraPacks,
            filled,
          }).filter((q) => !kept.includes(q.id));
          while (kept.length + fresh.length > 8) {
            const at = fresh.map((q) => q.kind).lastIndexOf("fact");
            fresh.splice(at >= 0 ? at : fresh.length - 1, 1);
          }
          await tx.query(
            "update app.setup_session set main_pack=$1,extra_packs=$2,question_ids=$3,revision=revision+1,updated_at=now() where id=$4",
            [
              v.mainPack,
              v.extraPacks,
              [...kept, ...fresh.map((q) => q.id)],
              open.id,
            ],
          );
        } else if (open.question_ids.length === 0) {
          // A session from before the list was stored: freeze it now if
          // nothing has been answered yet.
          const any = await tx.query(
            "select 1 from app.setup_item where org_id=$1 and session_id=$2 limit 1",
            [ctx.orgId, open.id],
          );
          if (!any.rowCount)
            await tx.query(
              "update app.setup_session set question_ids=$1,updated_at=now() where id=$2",
              [freeze(), open.id],
            );
        }
        // Trial credit, once. A savepoint keeps the transaction usable when
        // it was already claimed; any other failure propagates.
        await tx.query("savepoint setup_trial");
        try {
          await tx.query("select app_private.claim_trial($1)", [ctx.orgId]);
          await tx.query("release savepoint setup_trial");
        } catch (e) {
          await tx.query("rollback to savepoint setup_trial");
          if ((e as Error).message !== "TRIAL_USED") throw e;
        }
        await audit(tx, ctx, "setup.start", "agent", agentId);
        return { ref: { id: agentId }, data: await view() };
      },
      async () => view(),
    );
  }

  if (isApply) {
    const v = setupApplyInput.parse(body);
    const out = (r: SetupApplyResult) => ({
      ref: { id: agentId, ...r },
      data: r,
    });
    return command(
      tx,
      ctx,
      key,
      "setup.apply",
      { agentId, ...v },
      async () => {
        // The agent row lock comes first, as in every other setup command, so
        // two applies queue and the second finds the session already applied.
        const a = await agent();
        // Then the agent's location, before any schedule is read: a schedule
        // save in progress finishes first, so the keep-or-replace decision
        // sees its hours. Agent before location, as no path locks them the
        // other way round; writeSchedule takes the same location lock again.
        await tx.query(
          "select id from app.location where org_id=$1 and id=$2 for update",
          [ctx.orgId, a.location_id],
        );
        const session = await openSession(true);
        if (!session) {
          const done = await tx.query(
            "select 1 from app.setup_session where org_id=$1 and agent_id=$2 and kind=$3 and state='applied' limit 1",
            [ctx.orgId, agentId, kind],
          );
          if (!done.rowCount) throw new AppError("NOT_FOUND", 404);
          return out({ agentRevision: a.revision, applied: 0, skipped: [] });
        }
        if (session.revision !== v.expectedRevision)
          throw new AppError("CONFLICT", 409);
        const replace = new Set(v.replace);
        const skipped: SetupApplyResult["skipped"] = [];
        const written: string[] = [];
        const kept: string[] = [];
        const items = (
          await tx.query(
            `select ${itemSelect} from ${itemsFrom} where i.org_id=$1 and i.session_id=$2 and i.state<>'applied' order by ${itemOrder} for update of i`,
            [ctx.orgId, session.id],
          )
        ).rows;
        // Price rows: one plan, the same one the view shows.
        const liveRows = items
          .filter((i) => i.kind === "catalogue_row" && i.state !== "removed")
          .map(asStaged);
        const rowPlan = new Map(
          planRows(liveRows, await existingFor(liveRows), replace).plans.map(
            (x) => [x.id, x],
          ),
        );

        // Decide every item before writing anything.
        const plan: typeof items = [];
        const inserts: RowPlan[] = [];
        const updates: RowPlan[] = [];
        for (const i of items) {
          if (i.state === "removed") {
            skipped.push({ itemId: i.id, reason: "removed" });
          } else if (i.kind === "catalogue_row") {
            const x = rowPlan.get(i.id)!;
            if (x.outcome === "write") inserts.push(x);
            else if (x.outcome === "update") updates.push(x);
            else {
              skipped.push({ itemId: i.id, reason: x.outcome });
              // Not named in replace: the owner kept the current row.
              if (x.outcome === "conflict") kept.push(i.id);
            }
          } else if (i.needs_check && i.state === "pending") {
            skipped.push({ itemId: i.id, reason: "unconfirmed" });
          } else if (
            i.kind === "fact" &&
            !packById(String(i.payload?.packId))?.facts.some(
              (x) => x.key === i.payload?.fieldKey,
            )
          ) {
            skipped.push({ itemId: i.id, reason: "unknown_field" });
          } else if (
            (await currentFor(i)) !== undefined &&
            !replace.has(i.id)
          ) {
            // Not named in replace: the owner kept the current value.
            skipped.push({ itemId: i.id, reason: "conflict" });
            kept.push(i.id);
          } else plan.push(i);
        }
        // Price rows over the batch or the agent's catalogue limit fail the
        // whole apply before anything is written.
        if (inserts.length + updates.length > LIMITS.catalogueBatch)
          throw new AppError("KNOWLEDGE_LIMIT", 422);
        if (inserts.length) {
          const have = (
            await tx.query(
              "select count(*)::int as n from app.catalogue_row where org_id=$1 and agent_id=$2",
              [ctx.orgId, agentId],
            )
          ).rows[0].n as number;
          if (have + inserts.length > LIMITS.catalogueRows)
            throw new AppError("KNOWLEDGE_LIMIT", 422);
        }

        // Packs merge: what the agent already has first, then the session's
        // main and extra packs that are new. The base pack stays active on
        // its own, so "Something else" (main pack = base pack) adds nothing.
        // An import session took the agent's packs at its start; merging
        // them back could undo a pack switched off since.
        const wanted = kind === "import" ? [] : [session.main_pack, ...session.extra_packs].filter(
          (p) => p !== basePack,
        );
        if (wanted.some((p) => !packIds.includes(p)))
          throw new AppError("UNKNOWN_PACK", 422);
        const have = a.packs as string[];
        const packs = [...have, ...wanted.filter((p) => !have.includes(p))];
        if (packs.length > LIMITS.packs) throw new AppError("KNOWLEDGE_LIMIT", 422);
        const packsChanged = packs.length !== have.length;
        if (packsChanged)
          await tx.query("update app.agent set packs=$1 where id=$2", [
            packs,
            agentId,
          ]);

        let draft = a.draft as Record<string, unknown>;
        for (const i of plan) {
          if (i.kind === "fact") {
            const p = i.payload as Record<string, unknown>;
            const f = factInput.parse({
              expectedAgentRevision: 1,
              packId: p.packId,
              fieldKey: p.fieldKey,
              title: p.title,
              value: p.value,
              language: p.language,
            });
            if (
              !f.packId ||
              !f.fieldKey ||
              !packById(f.packId)?.facts.some((x) => x.key === f.fieldKey)
            )
              throw new AppError("UNKNOWN_FIELD", 422);
            await savePackFact(
              tx,
              ctx.orgId,
              agentId,
              { ...f, packId: f.packId, fieldKey: f.fieldKey },
              i.source === "import" ? "import" : "interview",
            );
          } else if (i.kind === "schedule") {
            const h = setupSchedulePayload.parse(i.payload);
            await writeSchedule(tx, ctx, a.location_id, h, null);
          } else if (i.kind === "settings") {
            const w = setupSettingsPayload.parse(i.payload);
            draft = {
              ...draft,
              greeting: w.greeting,
              aiDisclosure: w.aiDisclosure,
            };
            await tx.query("update app.agent set draft=$1 where id=$2", [
              draft,
              agentId,
            ]);
          }
          written.push(i.id);
        }
        // Confirmed rows the agent can look up, under the session's main
        // pack.
        await insertCatalogueRows(
          tx,
          ctx,
          agentId,
          inserts.map(({ row }) => ({
            packId: session.main_pack,
            status: "confirmed",
            item: row.item,
            aliases: [],
            priceSen: row.priceSen,
            stockNote: "",
            attributes: row.attributes,
            language: "mixed",
          })),
          "import",
        );
        written.push(...inserts.map((x) => x.id));
        // Replacing changes only the existing row's price and the unit and
        // notes in its attributes, and only those the staged row has (an
        // empty unit or notes keeps the existing one); its item, aliases and
        // lookup keys stay. The search text holds the attributes, so it is
        // rebuilt from the existing item and aliases. When the merged
        // attributes would break the column check (on the jsonb text, so
        // tested in SQL), the attributes and search text stay as they were
        // and only the price changes.
        for (const { id, row, target } of updates) {
          const merged = { ...target!.attributes, ...row.attributes };
          await tx.query(
            `update app.catalogue_row set price_sen=$1,
              attributes=case when octet_length((attributes||$2::jsonb)::text)<=4000 then attributes||$2::jsonb else attributes end,
              search_text=case when octet_length((attributes||$2::jsonb)::text)<=4000 then $3 else search_text end,
              revision=revision+1,updated_at=now()
             where org_id=$4 and agent_id=$5 and id=$6`,
            [
              row.priceSen,
              JSON.stringify(row.attributes),
              catalogueSearchText(
                target!.item,
                target!.aliases,
                jsonbOrder(merged),
              ),
              ctx.orgId,
              agentId,
              target!.id,
            ],
          );
          written.push(id);
        }
        if (written.length)
          await tx.query(
            "update app.setup_item set state='applied',updated_at=now() where org_id=$1 and id=any($2::uuid[])",
            [ctx.orgId, written],
          );
        if (kept.length)
          await tx.query(
            "update app.setup_item set state='removed',updated_at=now() where org_id=$1 and id=any($2::uuid[])",
            [ctx.orgId, kept],
          );
        // The session always closes: the owner chose keep or replace for
        // every conflict before applying.
        await tx.query(
          "update app.setup_session set state='applied',revision=revision+1,updated_at=now() where id=$1",
          [session.id],
        );

        let agentRevision = a.revision as number;
        if (written.length || packsChanged) {
          await enforceCoreLimits(tx, ctx.orgId, agentId);
          agentRevision = (
            await tx.query(
              "update app.agent set revision=revision+1,updated_at=now() where id=$1 returning revision",
              [agentId],
            )
          ).rows[0].revision;
        }
        await audit(tx, ctx, "setup.apply", "agent", agentId, {
          applied: written.length,
          skipped: skipped.length,
          // Existing catalogue rows this apply changed, by id only.
          ...(updates.length
            ? { updatedRows: updates.map((x) => x.target!.id) }
            : {}),
        });
        return out({ agentRevision, applied: written.length, skipped });
      },
      async (ref) =>
        ({
          agentRevision: ref.agentRevision,
          applied: ref.applied,
          skipped: ref.skipped,
        }) as SetupApplyResult,
    );
  }

  if (m[2] === "answers") {
    const questionId = child as string;
    const v = setupAnswerInput.parse(body);
    return command(
      tx,
      ctx,
      key,
      "setup.answer",
      { agentId, questionId, ...v },
      async () => {
        await agent();
        const session = await lockedSession(v.expectedRevision);
        // The question is in the frozen list (answered or not, so an answer
        // can be changed), or is "missing:<pack>:<field>": a required fact
        // of an active pack the review page adds. That one is not counted.
        let question: SetupQuestion | null = session.question_ids.includes(
          questionId,
        )
          ? questionById(questionId)
          : null;
        // A "missing:" answer on a key that already has a row keeps that
        // row's pack (when still active), so a frozen question that owns the
        // row stays answered. A skip keeps the requested pack, so the skip
        // rule below never removes another pack's live answer.
        let keepPack: string | undefined;
        if (!question && questionId.startsWith("missing:")) {
          const [, packId, ...rest] = questionId.split(":");
          const fieldKey = rest.join(":");
          const active = [basePack, session.main_pack, ...session.extra_packs];
          const field = active.includes(packId!)
            ? packById(packId!)?.facts.find((f) => f.key === fieldKey)
            : undefined;
          const row = (
            await tx.query(
              "select payload->>'packId' as pack from app.setup_item where org_id=$1 and session_id=$2 and kind='fact' and key=$3",
              [ctx.orgId, session.id, fieldKey],
            )
          ).rows[0] as { pack: string | null } | undefined;
          if (row?.pack && active.includes(row.pack)) keepPack = row.pack;
          const listed =
            (!!field && OFFERED_FACTS.has(`${packId}:${fieldKey}`)) ||
            (field?.required &&
              (!!row ||
                (await view()).missing.some((x) => x.key === fieldKey)));
          if (listed)
            question = {
              id: questionId,
              kind: "fact",
              en: field!.label.en,
              ms: field!.label.ms,
              fills: ["facts." + fieldKey],
            };
        }
        if (!question) throw new AppError("NOT_FOUND", 404);

        let answer = v.answer;
        if (answer.kind === "fact" && !answer.text) answer = { kind: "skip" };
        if (answer.kind !== "skip" && answer.kind !== question.kind)
          throw new AppError("ANSWER_KIND_MISMATCH", 422);

        const itemKind =
          question.kind === "hours"
            ? "schedule"
            : question.kind === "first_words"
              ? "settings"
              : "fact";
        const itemKey = itemKind === "fact" ? factKeyOf(question)! : itemKind;
        let payload: Record<string, unknown> = {};
        if (
          answer.kind === "fact" ||
          (answer.kind === "skip" && itemKind === "fact")
        ) {
          const packId = question.id.startsWith("missing:")
            ? ((answer.kind === "skip" ? undefined : keepPack) ??
              question.id.split(":")[1]!)
            : question.id.split(":")[0]!;
          const field = packById(packId)?.facts.find((f) => f.key === itemKey);
          payload = {
            packId,
            fieldKey: itemKey,
            title: field?.label.en ?? itemKey,
            ...(answer.kind === "fact"
              ? { value: answer.text, language: "mixed" }
              : {}),
          };
        } else if (answer.kind === "hours")
          payload = { timezone: answer.timezone, weekdays: answer.weekdays };
        else if (answer.kind === "first_words")
          payload = {
            greeting: answer.greeting,
            aiDisclosure: answer.aiDisclosure,
          };
        // One row per (session, kind, key): a repeat answer, or an answer
        // after a skip, updates that row.
        // A skip never discards a live answer. It marks the row removed only
        // when the row is the question's own (same pack, its text kept so an
        // answer or the review can bring it back) or holds no live answer. A
        // live answer filed under another pack (from "Add now" or the review)
        // is left as it is.
        if (answer.kind === "skip")
          await tx.query(
            `insert into app.setup_item(org_id,session_id,kind,key,payload,source,state) values($1,$2,$3,$4,$5,'interview','removed')
             on conflict(session_id,kind,key) do update set
               payload=case when app.setup_item.payload->>'packId' is not distinct from excluded.payload->>'packId'
                 or (app.setup_item.state in ('pending','confirmed') and btrim(coalesce(app.setup_item.payload->>'value',''))<>'')
                 then app.setup_item.payload else excluded.payload end,
               state=case when app.setup_item.payload->>'packId' is distinct from excluded.payload->>'packId'
                 and app.setup_item.state in ('pending','confirmed') and btrim(coalesce(app.setup_item.payload->>'value',''))<>''
                 then app.setup_item.state else 'removed' end,
               updated_at=now()`,
            [ctx.orgId, session.id, itemKind, itemKey, JSON.stringify(payload)],
          );
        else
          await tx.query(
            `insert into app.setup_item(org_id,session_id,kind,key,payload,source) values($1,$2,$3,$4,$5,'interview')
             on conflict(session_id,kind,key) do update set payload=excluded.payload,source='interview',needs_check=false,check_reason=null,state='pending',updated_at=now()`,
            [ctx.orgId, session.id, itemKind, itemKey, JSON.stringify(payload)],
          );
        await bump(session.id);
        await audit(tx, ctx, "setup.answer", "agent", agentId, {
          kind: answer.kind,
        });
        return { ref: { id: agentId }, data: await view() };
      },
      async () => view(),
    );
  }

  // items
  const v = setupItemInput.parse(body);
  return command(
    tx,
    ctx,
    key,
    "setup.item",
    { agentId, itemId: child, ...v },
    async () => {
      await agent();
      const session = await lockedSession(v.expectedRevision);
      const item = (
        await tx.query(
          `select ${itemColumns} from app.setup_item where org_id=$1 and session_id=$2 and id=$3 for update`,
          [ctx.orgId, session.id, child],
        )
      ).rows[0];
      if (!item) throw new AppError("NOT_FOUND", 404);
      if (item.state === "applied") throw new AppError("CONFLICT", 409);
      if (v.payload === undefined && v.state === undefined)
        throw new AppError("EMPTY_UPDATE", 422);
      // Validate per kind; merge into the stored payload so packId and
      // fieldKey of a fact stay as stored.
      let merged: unknown = undefined;
      if (v.payload !== undefined) {
        const stored = (item.payload ?? {}) as Record<string, unknown>;
        if (item.kind === "fact")
          merged = { ...stored, ...factEdit.parse(v.payload) };
        else if (item.kind === "schedule")
          merged = { ...stored, ...setupSchedulePayload.parse(v.payload) };
        else if (item.kind === "settings")
          merged = { ...stored, ...setupSettingsPayload.parse(v.payload) };
        else if (item.kind === "catalogue_row")
          merged = catalogueStored.parse({
            ...stored,
            ...catalogueEdit.parse(v.payload),
          });
        else {
          if (
            !v.payload ||
            typeof v.payload !== "object" ||
            Array.isArray(v.payload)
          )
            throw new AppError("INVALID_PAYLOAD", 422);
          merged = { ...stored, ...(v.payload as object) };
        }
        if (bytes(merged) > 8000) throw new AppError("VALUE_TOO_LARGE", 422);
      }
      // A price row is confirmed by an edit only when the request's priceSen
      // differs from the stored one (the owner changed the price) and the row
      // is then complete, unless the request names a state. Resending the
      // stored price, or editing item, variant, unit or notes alone, leaves
      // the state and the flag as they were. Other kinds keep their state.
      const isRow = item.kind === "catalogue_row";
      const pricedEdit =
        isRow &&
        merged !== undefined &&
        Object.prototype.hasOwnProperty.call(v.payload, "priceSen") &&
        (merged as Record<string, unknown>).priceSen !==
          (item.payload as Record<string, unknown> | null)?.priceSen &&
        ["pending", "confirmed"].includes(item.state) &&
        complete(item.kind, merged);
      const state = v.state ?? (pricedEdit ? "confirmed" : item.state);
      const confirms =
        isRow && (v.state === "confirmed" || (!v.state && pricedEdit));
      // A pending or confirmed item must be complete for its kind, so apply
      // never fails on it later (a skipped fact has no value, for example).
      // A pending price row may lack a price: apply skips it as no_price.
      const whole = merged ?? item.payload;
      if (
        isRow
          ? (state === "confirmed" && !complete(item.kind, whole)) ||
            (state === "pending" && !catalogueStored.safeParse(whole).success)
          : (state === "pending" || state === "confirmed") &&
            !complete(item.kind, whole)
      )
        throw new AppError("ITEM_INCOMPLETE", 422);
      // A price row this request confirms is no longer flagged; its reason
      // is kept.
      await tx.query(
        "update app.setup_item set payload=coalesce($1::jsonb,payload),state=$2,needs_check=needs_check and not $3,updated_at=now() where id=$4",
        [
          merged === undefined ? null : JSON.stringify(merged),
          state,
          confirms,
          item.id,
        ],
      );
      await bump(session.id);
      await audit(tx, ctx, "setup.item", "agent", agentId, { itemId: item.id });
      return { ref: { id: agentId }, data: await view() };
    },
    async () => view(),
  );
}
