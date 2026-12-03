// Owner command: add, remove or list platform operators, the people who may
// open the hosted admin (/admin). The person must already have a confirmed
// JomCall account, and must also be listed in JOMCALL_OPERATOR_ALLOW on the
// web; then they sign in and set up an authenticator app on /admin.
//
// Local database (LOCAL_ADMIN_DATABASE_URL from .env.local):
//   npm run admin:operator -- add person@example.com --operator "<your name>"
//   npm run admin:operator -- remove person@example.com --operator "<your name>"
//   npm run admin:operator -- list
// Hosted database, with the release env file that npm run hosted:migrate
// uses (owner only; a typed confirmation is asked at a terminal):
//   npm run admin:operator -- add person@example.com --operator "<your name>" --target staging --env-file ~/secure/release-staging.env
//
// Exit codes: 0 done or already done, 1 refused or failed, 2 usage.
// Prints codes and the database host only; never a URL or password.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseEnv } from "node:util";
import pg from "pg";
import type { Env } from "../../packages/contracts/src/hosting.ts";
import { planRelease } from "./migrate.ts";
import { operatorChange, operatorList } from "./operator-core.ts";

export type OperatorPlan = {
  action: "add" | "remove" | "list";
  email: string;
  operator: string;
  connection: pg.ClientConfig;
  confirm: { phrase: string; host: string; target: string } | null;
};

// Pure: reads the arguments and settings and refuses before any connection.
export function planOperator(args: string[], env: Env): OperatorPlan {
  const value = (name: string) => {
    const i = args.indexOf("--" + name);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  };
  const action = args[0];
  if (action !== "add" && action !== "remove" && action !== "list")
    throw Error('USAGE: add|remove <email> --operator "<name>" | list');
  const email = action === "list" ? "" : (args[1] ?? "");
  const operator = value("operator") ?? "";
  if (action !== "list" && (!email || email.startsWith("--") || !operator))
    throw Error('USAGE: add|remove <email> --operator "<name>" | list');
  if (args.includes("--target")) {
    const plan = planRelease(["--target", value("target") ?? ""], env);
    return {
      action,
      email,
      operator,
      connection: plan.connection,
      confirm: action === "list" ? null : { phrase: plan.phrase, host: plan.host, target: plan.target },
    };
  }
  const url = new URL(env.LOCAL_ADMIN_DATABASE_URL || "postgresql://invalid");
  if (url.hostname !== "127.0.0.1" || url.port !== "54622") throw Error("LOCAL_DATABASE_REQUIRED");
  return { action, email, operator, connection: { connectionString: url.toString() }, confirm: null };
}

async function main() {
  const args = process.argv.slice(2);
  const f = args.indexOf("--env-file");
  const env: Env = f >= 0 ? parseEnv(readFileSync(args[f + 1], "utf8")) : process.env;
  let plan: OperatorPlan;
  try {
    plan = planOperator(args, env);
  } catch (e) {
    const message = e instanceof Error ? e.message : "";
    console.error(/^[A-Z_]+(:|$)/.test(message) ? message : "USAGE");
    process.exitCode = message.startsWith("USAGE") ? 2 : 1;
    return;
  }
  if (plan.confirm) {
    if (!process.stdin.isTTY) throw Error("CONFIRMATION_NEEDS_TERMINAL");
    console.log(`About to ${plan.action} platform operator ${plan.email} in the ${plan.confirm.target} database at ${plan.confirm.host}.`);
    console.log(`Type exactly "${plan.confirm.phrase}" to continue:`);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const typed = await rl.question("> ");
    rl.close();
    if (typed.trim() !== plan.confirm.phrase) throw Error("CONFIRMATION_MISMATCH");
  }
  const db = new pg.Client(plan.connection);
  await db.connect();
  try {
    if (plan.action === "list") {
      for (const row of await operatorList(db))
        console.log(`${row.email}\tadded ${row.added_at.toISOString()} by ${row.added_by}`);
      return;
    }
    const out = await operatorChange(db, { action: plan.action, email: plan.email, operator: plan.operator });
    console.log(JSON.stringify(out));
    if (out.outcome === "refused") process.exitCode = 1;
  } finally {
    await db.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`)
  main().catch((e) => {
    const message = e instanceof Error ? e.message : "";
    console.error(/^[A-Z_]+(:|$)/.test(message) ? message : "OPERATOR_COMMAND_FAILED");
    process.exitCode = 1;
  });
