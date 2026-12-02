// Operator command: put a phone number the operator has bought
// (scripts/hosted/phone-provision.ts) on a customer's workspace, with the
// plan check (scripts/hosted/phone-assign-core.ts). It writes JomCall's
// database only; it never calls Twilio or LiveKit.
//
// Local database (LOCAL_ADMIN_DATABASE_URL from .env.local):
//   npm run phone:assign -- --org <workspace id> --number +60312345678 --label "Kedai Contoh" --operator "<name>"
// Hosted database, from a clean release folder, with the release env file
// that npm run hosted:migrate uses (owner only; a typed confirmation is asked
// at a terminal):
//   npm run phone:assign -- --target staging --env-file ~/secure/release-staging.env --org <id> --number <+60...> --label "<customer>" --operator "<name>"
//
// Exit codes: 0 done or already done, 1 refused or failed, 2 usage.
// Prints codes, ids and the database host only; never a URL or password.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseEnv } from "node:util";
import pg from "pg";
import type { Env } from "../../packages/contracts/src/hosting.ts";
import { planRelease } from "./migrate.ts";
import { operatorAssignNumber } from "./phone-assign-core.ts";

export type AssignPlan = {
  input: { org: string; e164: string; label: string; operator: string };
  connection: pg.ClientConfig;
  // Hosted only: the phrase the owner must type, and the host it names.
  confirm: { phrase: string; host: string; target: string } | null;
};

// Pure: reads the arguments and settings and refuses before any connection.
export function planAssign(args: string[], env: Env): AssignPlan {
  const value = (name: string) => {
    const i = args.indexOf("--" + name);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  };
  const org = value("org"),
    e164 = value("number"),
    operator = value("operator");
  if (!org || !e164 || !operator) throw Error("USAGE: --org <id> --number <+60...> --operator <name> [--label <text>]");
  const input = { org, e164, label: value("label") ?? "", operator };
  if (args.includes("--target")) {
    const plan = planRelease(["--target", value("target") ?? ""], env);
    return { input, connection: plan.connection, confirm: { phrase: plan.phrase, host: plan.host, target: plan.target } };
  }
  const url = new URL(env.LOCAL_ADMIN_DATABASE_URL || "postgresql://invalid");
  if (url.hostname !== "127.0.0.1" || url.port !== "54622") throw Error("LOCAL_DATABASE_REQUIRED");
  return { input, connection: { connectionString: url.toString() }, confirm: null };
}

async function main() {
  const args = process.argv.slice(2);
  const f = args.indexOf("--env-file");
  const env: Env = f >= 0 ? parseEnv(readFileSync(args[f + 1], "utf8")) : process.env;
  let plan: AssignPlan;
  try {
    plan = planAssign(args, env);
  } catch (e) {
    const message = e instanceof Error ? e.message : "";
    console.error(/^[A-Z_]+(:|$)/.test(message) ? message : "USAGE");
    process.exitCode = message.startsWith("USAGE") ? 2 : 1;
    return;
  }
  if (plan.confirm) {
    if (!process.stdin.isTTY) throw Error("CONFIRMATION_NEEDS_TERMINAL");
    console.log(`About to put ${plan.input.e164} on workspace ${plan.input.org} in the ${plan.confirm.target} database at ${plan.confirm.host}.`);
    console.log(`Type exactly "${plan.confirm.phrase}" to continue:`);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const typed = await rl.question("> ");
    rl.close();
    if (typed.trim() !== plan.confirm.phrase) throw Error("CONFIRMATION_MISMATCH");
  }
  const db = new pg.Client(plan.connection);
  await db.connect();
  try {
    const out = await operatorAssignNumber(db, plan.input);
    console.log(JSON.stringify(out));
    if (out.outcome === "refused") {
      const why: Record<string, string> = {
        PLAN_REQUIRED: `the workspace's plan (${out.plan}) includes no phone number; it needs Starter or Growth first`,
        NUMBER_LIMIT: `the plan (${out.plan}) includes ${out.phoneNumbers} number(s) and ${out.activeNumbers} are active`,
        NUMBER_IN_USE: "the number is active in another workspace",
        NO_LOCATION: "the workspace has no main branch",
        NO_AGENT: "the workspace has no agent",
      };
      console.error(`${out.code}: ${why[out.code] ? why[out.code] + "; " : ""}nothing changed`);
      process.exitCode = 1;
    } else if (out.outcome !== "unchanged")
      console.log("Next: the number request (if any) is answered and the owners are emailed by the engine.");
  } finally {
    await db.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`)
  main().catch((e) => {
    const message = e instanceof Error ? e.message.replace(/postgres(?:ql)?:\/\/\S+/g, "[redacted]") : "";
    console.error(/^[A-Z_]+(:|$)/.test(message) ? message : "ASSIGN_FAILED");
    process.exitCode = 1;
  });
