import { countAffectedBookings, guardFutureBookings } from "./booking/guards.ts";
import { z } from "zod";
import type { PoolClient } from "pg";
import {
  AppError,
  name,
  uuid,
  type TenantContext,
} from "../../contracts/src/index.ts";
import { scheduleInput } from "../../contracts/src/agent.ts";
import { command, audit } from "../../db/src/receipts.ts";
import { manager } from "./authorization.ts";
const locationFields = {
  name,
  address: z.string().max(500),
  state: z.string().max(100),
  timezone: z.string().refine((x) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: x });
      return true;
    } catch {
      return false;
    }
  }),
};
// The one schedule write: lock the location, check the revision when one is
// given, refuse if future bookings would be affected, upsert, audit. Closures
// default to the saved ones, so a caller that only sets hours keeps them.
// A live write drops any draft week. A draft write (the agent page) keeps the
// weekly hours as a draft until Publish (null when equal to live) and puts
// closures live at once; it returns how many bookings the draft week would
// leave outside hours, as a warning.
export async function writeSchedule(
  tx: PoolClient,
  ctx: TenantContext,
  locationId: string,
  v: {
    timezone: string;
    weekdays: unknown[];
    closures?: unknown[];
    target?: "live" | "draft";
  },
  expectedRevision: number | null,
): Promise<{ draftAffected?: number }> {
  const locked = await tx.query(
    "select id from app.location where org_id=$1 and id=$2 and archived_at is null for update",
    [ctx.orgId, locationId],
  );
  if (!locked.rowCount) throw new AppError("NOT_FOUND", 404);
  const prior = (
    await tx.query(
      "select revision,weekdays,closures from app.location_schedule where org_id=$1 and location_id=$2",
      [ctx.orgId, locationId],
    )
  ).rows[0] ?? { revision: 0, weekdays: null, closures: [] };
  if (expectedRevision !== null && prior.revision !== expectedRevision)
    throw new AppError("CONFLICT", 409);
  const closures = v.closures ?? prior.closures;
  if (v.target !== "draft") {
    await guardFutureBookings(tx, ctx, locationId, undefined, {
      timezone: v.timezone,
      weekdays: v.weekdays,
      closures,
    } as Parameters<typeof guardFutureBookings>[4]);
    await tx.query(
      "insert into app.location_schedule(org_id,location_id,timezone,weekdays,closures)values($1,$2,$3,$4,$5)on conflict(org_id,location_id)do update set timezone=excluded.timezone,weekdays=excluded.weekdays,closures=excluded.closures,draft_weekdays=null,revision=app.location_schedule.revision+1",
      [
        ctx.orgId,
        locationId,
        v.timezone,
        JSON.stringify(v.weekdays),
        JSON.stringify(closures),
      ],
    );
    await audit(tx, ctx, "schedule.updated", "location", locationId);
    return {};
  }
  // A branch with no saved schedule has no live week: every day closed.
  const live = prior.weekdays ?? [[], [], [], [], [], [], []];
  // Closures go live now, so they are checked against the live week for real.
  await guardFutureBookings(tx, ctx, locationId, undefined, {
    timezone: v.timezone,
    weekdays: live,
    closures,
  } as Parameters<typeof guardFutureBookings>[4]);
  const same = JSON.stringify(normalWeek(v.weekdays)) === JSON.stringify(normalWeek(live));
  await tx.query(
    "insert into app.location_schedule(org_id,location_id,timezone,weekdays,closures,draft_weekdays)values($1,$2,$3,$4,$5,$6)on conflict(org_id,location_id)do update set timezone=excluded.timezone,closures=excluded.closures,draft_weekdays=excluded.draft_weekdays,revision=app.location_schedule.revision+1",
    [
      ctx.orgId,
      locationId,
      v.timezone,
      JSON.stringify(live),
      JSON.stringify(closures),
      same ? null : JSON.stringify(v.weekdays),
    ],
  );
  await audit(tx, ctx, "schedule.draft_updated", "location", locationId);
  return {
    draftAffected: same
      ? 0
      : await countAffectedBookings(tx, ctx, locationId, undefined, {
          timezone: v.timezone,
          weekdays: v.weekdays,
          closures,
        } as Parameters<typeof countAffectedBookings>[4]),
  };
}

// jsonb answers objects with keys in its own order; compare weeks by value.
const normalWeek = (w: unknown) =>
  (w as { start: string; end: string }[][]).map((d) => d.map((b) => [b.start, b.end]));

// Publish: every branch with a draft week is checked against confirmed
// future bookings (with its live closures) and, if none is in the way, the
// draft becomes live. Locations are locked in id order after the agent row,
// as no path locks them the other way round.
export async function publishDraftHours(tx: PoolClient, ctx: TenantContext) {
  const rows = (
    await tx.query(
      `select l.id,s.timezone,s.draft_weekdays,s.closures from app.location l
       join app.location_schedule s on s.org_id=l.org_id and s.location_id=l.id
       where l.org_id=$1 and l.archived_at is null and s.draft_weekdays is not null
       order by l.id for update of l`,
      [ctx.orgId],
    )
  ).rows;
  let affected = 0;
  for (const r of rows)
    affected += await countAffectedBookings(tx, ctx, r.id, undefined, {
      timezone: r.timezone,
      weekdays: r.draft_weekdays,
      closures: r.closures,
    });
  if (affected) throw new AppError("BOOKINGS_AFFECTED", 409, affected);
  for (const r of rows) {
    await tx.query(
      "update app.location_schedule set weekdays=draft_weekdays,draft_weekdays=null,revision=revision+1 where org_id=$1 and location_id=$2",
      [ctx.orgId, r.id],
    );
    await audit(tx, ctx, "schedule.published", "location", r.id);
  }
}

// Managers see the draft week (when one waits for Publish) as `weekdays`,
// with the live week beside it; staff see the live week only.
function shownSchedule(row: Record<string, unknown>, manages: boolean) {
  const { draft_weekdays: draft, ...rest } = row;
  if (!manages) return rest;
  return {
    ...rest,
    weekdays: draft ?? rest.weekdays,
    liveWeekdays: rest.weekdays,
    pending: draft != null,
  };
}

export async function workspaceRoute(
  tx: PoolClient,
  ctx: TenantContext,
  method: string,
  path: string,
  body: unknown,
  key: string,
) {
  const m = path.match(/^\/locations(?:\/([^/]+)(?:\/(schedule|archive))?)?$/);
  if (!m) return;
  const id = m[1] ? uuid.parse(m[1]) : null,
    action = m[2];
  if (method === "GET" && !id)
    return (
      await tx.query(
        "select * from app.location where org_id=$1 and archived_at is null order by created_at,id",
        [ctx.orgId],
      )
    ).rows;
  const load = async () => {
    const r = (
      await tx.query(
        "select * from app.location where org_id=$1 and id=$2 and archived_at is null",
        [ctx.orgId, id],
      )
    ).rows[0];
    if (!r) throw new AppError("NOT_FOUND", 404);
    return r;
  };
  const schedule = async () => {
    await load();
    return (
      shownSchedule(
        (
          await tx.query(
            "select * from app.location_schedule where org_id=$1 and location_id=$2",
            [ctx.orgId, id],
          )
        ).rows[0] ?? {
          location_id: id,
          timezone: "Asia/Kuala_Lumpur",
          weekdays: [[], [], [], [], [], [], []],
          closures: [],
          draft_weekdays: null,
          revision: 0,
        },
        ctx.role === "owner" || ctx.role === "admin",
      )
    );
  };
  if (method === "GET" && action === "schedule") return schedule();
  manager(ctx);
  if (action === "schedule" && method === "PUT") {
    const v = scheduleInput.parse(body);
    return command(
      tx,
      ctx,
      key,
      "saveSchedule",
      { id, ...v },
      async () => {
        const result = await writeSchedule(tx, ctx, id!, v, v.expectedRevision);
        return { ref: { id }, data: { ...(await schedule()), ...result } };
      },
      schedule,
    );
  }
  if (!id && method === "POST") {
    const v = z.object(locationFields).strict().parse(body);
    return command(
      tx,
      ctx,
      key,
      "createLocation",
      v,
      async () => {
        const r = (
          await tx.query(
            "insert into app.location(org_id,name,address,state,timezone)values($1,$2,$3,$4,$5)returning *",
            [ctx.orgId, v.name, v.address, v.state, v.timezone],
          )
        ).rows[0];
        await audit(tx, ctx, "location.created", "location", r.id);
        return { ref: { id: r.id }, data: r };
      },
      async (ref) =>
        (
          await tx.query(
            "select * from app.location where org_id=$1 and id=$2",
            [ctx.orgId, ref.id],
          )
        ).rows[0],
    );
  }
  if (
    id &&
    ((method === "PATCH" && !action) ||
      (method === "POST" && action === "archive"))
  ) {
    const v = (
      action
        ? z.object({ expectedRevision: z.number().int().positive() }).strict()
        : z
            .object({
              ...locationFields,
              expectedRevision: z.number().int().positive(),
            })
            .strict()
    ).parse(body);
    return command(
      tx,
      ctx,
      key,
      "location." + (action ?? "update"),
      { id, ...v },
      async () => {
        await tx.query(
          "select id from app.location where org_id=$1 and id=$2 for update",
          [ctx.orgId, id],
        );
        const prior = await load();
        if (prior.revision !== v.expectedRevision)
          throw new AppError("CONFLICT", 409);
        if (action || ("timezone" in v && v.timezone !== prior.timezone))
          await guardFutureBookings(tx, ctx, id);
        let result;
        if (action) {
          if (
            prior.primary_location ||
            (
              await tx.query(
                "select id from app.agent where org_id=$1 and location_id=$2",
                [ctx.orgId, id],
              )
            ).rowCount
          )
            throw new AppError("LOCATION_IN_USE", 409);
          result = (
            await tx.query(
              "update app.location set archived_at=now(),revision=revision+1 where id=$1 returning *",
              [id],
            )
          ).rows[0];
        } else {
          const f = z.object(locationFields).parse(v);
          result = (
            await tx.query(
              "update app.location set name=$1,address=$2,state=$3,timezone=$4,revision=revision+1 where id=$5 returning *",
              [f.name, f.address, f.state, f.timezone, id],
            )
          ).rows[0];
        }
        await audit(
          tx,
          ctx,
          "location." + (action ?? "updated"),
          "location",
          id,
        );
        return { ref: { id }, data: result };
      },
      async () =>
        (await tx.query("select * from app.location where id=$1", [id]))
          .rows[0],
    );
  }
}
