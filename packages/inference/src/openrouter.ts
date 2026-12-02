import { modelDecisionSchema } from "../../contracts/src/agent-test.ts";
import { parseCoreDecision } from "../../contracts/src/knowledge.ts";
import { coreDecisionFormat, decisionFormat } from "./budget.ts";
import type { ModelClient } from "./index.ts";

// Hosted model client. Opt-in through JOMCALL_MODEL_PROVIDER=openrouter; see
// provider.ts. Every request sends the prompt, customer text and retrieved
// knowledge to openrouter.ai and its upstream provider, outside this machine.

const unsupported = new Set([
  "$schema",
  "pattern",
  "format",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
]);
// Hosted strict modes accept a smaller JSON Schema subset than the local
// runtime. Loosening here is safe: every reply is re-validated with the full
// contract schema below.
function portable(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(portable);
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => !unsupported.has(key))
      .map(([key, value]) => [
        key === "oneOf" ? "anyOf" : key,
        portable(value),
      ]),
  );
}
// Strict modes also need an object at the root, not a union.
export const hostedDecisionFormat = {
  type: "object",
  properties: { decision: portable(decisionFormat) },
  required: ["decision"],
  additionalProperties: false,
};
export const coreHostedDecisionFormat = {
  ...hostedDecisionFormat,
  properties: { decision: portable(coreDecisionFormat) },
};

export function createOpenRouterClient(
  config: { model: string; apiKey: string },
  send: typeof fetch = fetch,
): ModelClient {
  if (!/^[a-z0-9-]+\/[a-z0-9.:_-]+$/i.test(config.model) || !config.apiKey)
    throw Error("HOSTED_MODEL_REQUIRED");
  const client: ModelClient = {
    usage: undefined,
    async generate(input, signal) {
      signal.throwIfAborted();
      const response = await send(
        "https://openrouter.ai/api/v1/chat/completions",
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + config.apiKey,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: config.model,
            messages: input.messages,
            // No temperature: several hosted models reject the parameter, and
            // require_parameters then leaves no provider to route to.
            max_tokens: 1024,
            response_format: {
              type: "json_schema",
              json_schema: {
                name: "decision",
                strict: true,
                schema:
                  input.decision === "core"
                    ? coreHostedDecisionFormat
                    : hostedDecisionFormat,
              },
            },
            // Never route to a provider that would silently ignore the schema.
            provider: { require_parameters: true },
          }),
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        },
      );
      if (!response.ok) {
        // Status and provider message only; never the request or the key. A
        // provider that echoes the key in its error text has it removed.
        const detail = await response.text().catch(() => "");
        console.error(
          "HOSTED_MODEL_ERROR",
          response.status,
          detail.split(config.apiKey).join("[key]").slice(0, 300),
        );
        // A refused key is a configuration fault, named as the spoken path
        // names it; anything else is the provider being unavailable.
        throw Error(
          response.status === 401 || response.status === 403
            ? "HOSTED_MODEL_REQUIRED"
            : "MODEL_UNAVAILABLE",
        );
      }
      const output = await response.json();
      const choice = output.choices?.[0];
      if (choice?.finish_reason !== "stop")
        throw Error("MODEL_OUTPUT_TRUNCATED");
      client.usage = {
        promptTokens: output.usage?.prompt_tokens ?? 0,
        outputTokens: output.usage?.completion_tokens ?? 0,
      };
      try {
        const decision = JSON.parse(choice.message.content).decision;
        return input.decision === "core"
          ? parseCoreDecision(decision)
          : modelDecisionSchema.parse(decision);
      } catch {
        throw Error("MODEL_OUTPUT_INVALID");
      }
    },
  };
  return client;
}
