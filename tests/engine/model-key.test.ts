import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import { runTextBrain } from "../../engine/src/agent/brain.ts";
import { turnFailureCode } from "../../engine/src/agent/failure-code.ts";
import {
  agentVoiceProvider,
  configuredProvider,
  createModelClient,
} from "../../packages/inference/src/provider.ts";
import { streamVoiceModel } from "../../packages/inference/src/anthropic-voice.ts";
import { agentRules } from "../../packages/domain/src/agent-test/prompt.ts";
import type { ToolAccess } from "../../packages/domain/src/agent-test/tools.ts";

// A missing or refused model key, end to end without a network or a database:
// the worker's own provider selection and client builder, the real text brain,
// and the code the runner stores on the failed turn. The fetch is a fake that
// refuses the key and echoes it back, as a careless provider might; no log
// line may carry it.

const KEY = "sk-or-v1-FAKEKEYfaketestvalue0123456789";
const VOICE_KEY = "sk-ant-api99-FAKEKEYfaketestvalue0123456789";
const snapshot = { settings: { name: "Agent" }, knowledge: [] };
const access: ToolAccess = {
  read: async () => ({ snapshot: snapshot as never, locationId: "loc", resources: [] }),
  availability: async () => [],
  record: async () => {
    throw Error("NOT_EXPECTED");
  },
};

// Every console line written while `run` is going, joined.
async function logsOf(run: () => Promise<unknown>) {
  const lines: string[] = [];
  const saved = { error: console.error, warn: console.warn, log: console.log, info: console.info };
  const keep = (...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a) ?? String(a))).join(" "));
  };
  console.error = console.warn = console.log = console.info = keep;
  try {
    await run();
  } finally {
    Object.assign(console, saved);
  }
  return lines.join("\n");
}

// What the runner does with one claimed turn, minus the database: pick the
// provider, build the client, run the brain, and turn a throw into a code.
async function typedTurn(env: Record<string, string | undefined>) {
  try {
    const config = await configuredProvider(env);
    const model = await createModelClient(config!, env);
    await runTextBrain({
      model,
      signal: new AbortController().signal,
      rules: agentRules,
      snapshot: snapshot as never,
      text: "What time do you open on Saturday?",
      history: [],
      resources: [],
      access,
      budget: 48000,
    });
    return "COMPLETED";
  } catch (e) {
    return turnFailureCode(e);
  }
}

test("typed turn with no hosted key fails HOSTED_MODEL_REQUIRED before any request", async () => {
  const realFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response("{}");
  };
  try {
    for (const key of [undefined, ""]) {
      let code = "";
      const logs = await logsOf(async () => {
        code = await typedTurn({ JOMCALL_MODEL_PROVIDER: "openrouter", OPENROUTER_API_KEY: key });
      });
      assert.equal(code, "HOSTED_MODEL_REQUIRED");
      assert.equal(logs, "");
    }
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("typed turn with a refused hosted key fails HOSTED_MODEL_REQUIRED and never logs the key", async () => {
  const realFetch = globalThis.fetch;
  const seen: string[] = [];
  try {
    for (const status of [401, 403]) {
      globalThis.fetch = async (_url, init) => {
        seen.push((init?.headers as Record<string, string>).authorization);
        return new Response(
          JSON.stringify({ error: { message: `Invalid API key: ${KEY}`, code: status } }),
          { status },
        );
      };
      let code = "";
      const logs = await logsOf(async () => {
        code = await typedTurn({ JOMCALL_MODEL_PROVIDER: "openrouter", OPENROUTER_API_KEY: KEY });
      });
      assert.equal(code, "HOSTED_MODEL_REQUIRED", `status ${status}`);
      // The failure is logged, with the status, but the key is masked.
      assert.match(logs, new RegExp(`HOSTED_MODEL_ERROR ${status} `));
      assert.match(logs, /Invalid API key: \[key\]/);
      assert.ok(!logs.includes(KEY), "key in logs");
      assert.ok(!logs.includes("FAKEKEY"), "part of the key in logs");
    }
    // The key really was sent, so the refusal came from the provider.
    assert.deepEqual(seen, [`Bearer ${KEY}`, `Bearer ${KEY}`]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a provider outage stays MODEL_UNAVAILABLE, not a key fault", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("upstream busy", { status: 503 });
  try {
    let code = "";
    const logs = await logsOf(async () => {
      code = await typedTurn({ JOMCALL_MODEL_PROVIDER: "openrouter", OPENROUTER_API_KEY: KEY });
    });
    assert.equal(code, "MODEL_UNAVAILABLE");
    assert.ok(!logs.includes(KEY));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("spoken path: a missing key is refused at start, a refused key fails HOSTED_MODEL_REQUIRED", async () => {
  for (const key of [undefined, "", "   "])
    assert.throws(
      () => agentVoiceProvider({ JOMCALL_VOICE_PROVIDER: "hosted", ANTHROPIC_API_KEY: key }),
      (e: Error) => e.message === "VOICE_MODEL_KEY_MISSING",
    );

  // The real SDK client, with a fake fetch that refuses the key.
  const sent: string[] = [];
  const client = new Anthropic({
    apiKey: VOICE_KEY,
    // A bearer token from the shell's environment would replace the key.
    authToken: null,
    maxRetries: 0,
    fetch: (async (url: unknown, init?: RequestInit) => {
      const headers = url instanceof Request ? url.headers : new Headers(init?.headers);
      // This SDK version sends the key as a bearer token; older ones used x-api-key.
      sent.push(headers.get("x-api-key") ?? headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
      return new Response(
        JSON.stringify({
          type: "error",
          error: { type: "authentication_error", message: `invalid x-api-key ${VOICE_KEY}` },
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch,
  });
  let code = "";
  const logs = await logsOf(async () => {
    try {
      for await (const _ of streamVoiceModel(
        { stable: "rules", volatile: "now", messages: [{ role: "user", content: "hello" }] },
        new AbortController().signal,
        client,
      ));
      code = "COMPLETED";
    } catch (e) {
      code = turnFailureCode(e);
    }
  });
  assert.equal(code, "HOSTED_MODEL_REQUIRED");
  assert.deepEqual(sent, [VOICE_KEY]);
  assert.ok(!logs.includes(VOICE_KEY), "key in logs");
});

test("free text is never stored as a turn code", () => {
  assert.equal(turnFailureCode(Error(`401 invalid key ${KEY}`)), "TURN_FAILED");
  assert.equal(turnFailureCode("HOSTED_MODEL_REQUIRED"), "TURN_FAILED");
  assert.equal(turnFailureCode(Error("HOSTED_MODEL_REQUIRED")), "HOSTED_MODEL_REQUIRED");
});
