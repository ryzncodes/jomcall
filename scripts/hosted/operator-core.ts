// Who may open the hosted admin (/admin): the database half of the check
// (app.platform_operator; the web half is JOMCALL_OPERATOR_ALLOW). Owner
// only, through scripts/hosted/operator-admin.ts with the migration login.
// Never reachable from the web, so a stolen web session cannot make another
// operator. Every add and remove writes app.platform_audit in the same
// transaction.
import type pg from "pg";

export type OperatorResult =
  | { outcome: "added" | "restored" | "unchanged" | "removed"; userId: string; email: string }
  | { outcome: "refused"; code: "INVALID_EMAIL" | "INVALID_OPERATOR" | "NO_ACCOUNT" | "NOT_OPERATOR" };

const EMAIL = /^[^\s<>@,]{1,64}@[^\s<>@,]+\.[^\s<>@,]{2,63}$/;

export async function operatorChange(
  db: pg.ClientBase,
  input: { action: "add" | "remove"; email: string; operator: string },
): Promise<OperatorResult> {
  const email = input.email.trim().toLowerCase();
  const operator = input.operator.trim();
  if (!EMAIL.test(email) || email.length > 254) return { outcome: "refused", code: "INVALID_EMAIL" };
  if (operator.length < 2 || operator.length > 100) return { outcome: "refused", code: "INVALID_OPERATOR" };
  await db.query("begin");
  try {
    // A confirmed account only: an address nobody has proved they hold
    // cannot become an operator.
    const user = (
      await db.query<{ id: string }>(
        "select id from auth.users where lower(email)=$1 and email_confirmed_at is not null",
        [email],
      )
    ).rows[0];
    if (!user) {
      await db.query("rollback");
      return { outcome: "refused", code: "NO_ACCOUNT" };
    }
    await db.query("select pg_advisory_xact_lock(hashtextextended('platform_operator:'||$1,0))", [user.id]);
    const row = (
      await db.query<{ removed_at: Date | null }>(
        "select removed_at from app.platform_operator where user_id=$1 for update",
        [user.id],
      )
    ).rows[0];
    let outcome: "added" | "restored" | "unchanged" | "removed";
    if (input.action === "add") {
      if (!row) {
        await db.query("insert into app.platform_operator(user_id,email,added_by) values($1,$2,$3)", [user.id, email, operator]);
        outcome = "added";
      } else if (row.removed_at) {
        await db.query(
          "update app.platform_operator set email=$2,added_at=now(),added_by=$3,removed_at=null,removed_by=null where user_id=$1",
          [user.id, email, operator],
        );
        outcome = "restored";
      } else outcome = "unchanged";
    } else {
      if (!row || row.removed_at) {
        await db.query("rollback");
        return { outcome: "refused", code: "NOT_OPERATOR" };
      }
      await db.query("update app.platform_operator set removed_at=now(),removed_by=$2 where user_id=$1", [user.id, operator]);
      outcome = "removed";
    }
    if (outcome !== "unchanged")
      await db.query(
        "insert into app.platform_audit(operator,action,target_type,target_id,metadata) values($1,$2,'user',$3,$4)",
        [operator, input.action === "add" ? "operator.added" : "operator.removed", user.id, { email }],
      );
    await db.query("commit");
    return { outcome, userId: user.id, email };
  } catch (e) {
    await db.query("rollback").catch(() => {});
    throw e;
  }
}

export async function operatorList(db: pg.ClientBase) {
  return (
    await db.query<{ email: string; added_at: Date; added_by: string }>(
      "select email,added_at,added_by from app.platform_operator where removed_at is null order by added_at",
    )
  ).rows;
}
