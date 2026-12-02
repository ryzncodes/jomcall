import pg from "pg";
import { databaseConnection } from "../../../packages/contracts/src/hosting.ts";
import type {
  ToolAccess,
  ToolEffect,
  ToolResult,
} from "../../../packages/domain/src/agent-test/tools.ts";
import type { ToolCall } from "../../../packages/contracts/src/agent-test.ts";
import type { KnowledgeAccess } from "../../../packages/domain/src/knowledge/tools.ts";
import { calculateAvailability } from "../../../packages/domain/src/booking/availability.ts";
export class AgentRepository {
  private pool: pg.Pool;
  constructor(readonly namespace: string) {
    this.pool = new pg.Pool({
      ...databaseConnection(
        process.env.AGENT_DATABASE_URL,
        "AGENT_DATABASE_URL",
      ),
      max: 3,
    });
    this.pool.on("error", () => console.error("AGENT_DATABASE_POOL_ERROR"));
  }
  // One round trip; the health check uses it.
  async ping() {
    await this.pool.query("select 1");
    return true;
  }
  // Gap asks and catalogue lookup scores past their keep time (2026-12-03);
  // the setting row decides how long. Counts only, never question text.
  async retention(): Promise<{ asks: number; stats: number }> {
    return (
      await this.pool.query(
        "select app_private.knowledge_retention() as value",
      )
    ).rows[0].value;
  }
  async op(
    action: string,
    id: string | null = null,
    operation: string | null = null,
    lease: string | null = null,
    data: unknown = {},
  ) {
    return (
      await this.pool.query(
        "select app_private.agent_work($1,$2,$3,$4,$5,$6)as value",
        [action, this.namespace, id, operation, lease, JSON.stringify(data)],
      )
    ).rows[0].value;
  }
  private async voice(
    action: string,
    session: string,
    tokenHash: string,
    turn: string | null = null,
    lease: string | null = null,
    data: unknown = {},
  ) {
    return (
      await this.pool.query(
        "select app_private.agent_voice($1,$2,$3,$4,$5,$6,$7)as value",
        [
          action,
          this.namespace,
          session,
          tokenHash,
          turn,
          lease,
          JSON.stringify(data),
        ],
      )
    ).rows[0].value;
  }
  voiceBegin(
    session: string,
    tokenHash: string,
    data: { input: string; clientTurnId: string },
  ) {
    return this.voice("voice_begin", session, tokenHash, null, null, data);
  }
  voiceComplete(
    session: string,
    tokenHash: string,
    turn: string,
    lease: string,
    data: {
      answer: string;
      timings: unknown;
      evidence: unknown;
      usage: unknown;
    },
  ) {
    return this.voice("voice_complete", session, tokenHash, turn, lease, data);
  }
  voiceFail(
    session: string,
    tokenHash: string,
    turn: string,
    lease: string,
    code: string,
  ) {
    return this.voice("voice_fail", session, tokenHash, turn, lease, { code });
  }
  voiceCancel(session: string, tokenHash: string, turn: string, lease: string) {
    return this.voice("voice_cancel", session, tokenHash, turn, lease);
  }
  voiceCacheGet(
    session: string,
    tokenHash: string,
    data: { language: string; key: string },
  ): Promise<{ answer: string; evidence: unknown[] } | null> {
    return this.voice("voice_cache_get", session, tokenHash, null, null, data);
  }
  voiceCachePut(
    session: string,
    tokenHash: string,
    data: {
      language: string;
      key: string;
      answer: string;
      evidence: unknown[];
    },
  ) {
    return this.voice("voice_cache_put", session, tokenHash, null, null, data);
  }
  access(envelope: any): ToolAccess {
    const { turn } = envelope;
    const op = (action: string, data?: unknown) =>
      this.op(action, turn.id, turn.operation_id, turn.lease_token, data);
    return {
      read: async () => {
        const value = await op("context");
        if (!value) throw Error("TURN_CANCELLED");
        return {
          snapshot: value.session.snapshot,
          locationId: value.session.location_id,
          resources: value.resources,
        };
      },
      availability: async (args) => {
        const value = await op("availability", args);
        if (!value) throw Error("TURN_CANCELLED");
        return calculateAvailability(
          envelope.session.org_id,
          value.resource,
          value.schedule,
          value.occupied,
          args,
        ).items;
      },
      record: async (
        step: number,
        call: ToolCall,
        effect: ToolEffect,
      ): Promise<ToolResult> => {
        const value = await op("record", { step, call, effect });
        if (!value) throw Error("TURN_CANCELLED");
        return value;
      },
    };
  }
  // Catalogue, units and gap log for one running turn (typed or spoken).
  knowledge(envelope: any): KnowledgeAccess {
    const { turn } = envelope;
    const call = async (action: string, data: unknown) =>
      (
        await this.pool.query(
          "select app_private.agent_knowledge($1,$2,$3,$4,$5)as value",
          [action, this.namespace, turn.id, turn.lease_token, JSON.stringify(data)],
        )
      ).rows[0].value;
    return {
      catalogue: (args) => call("catalogue", args),
      units: (args) => call("units", args),
      gap: (data) => call("gap", data),
    };
  }
  async embeddings(action: "pending" | "store", data: unknown) {
    return (
      await this.pool.query(
        "select app_private.agent_embeddings($1,$2,$3)as value",
        [action, this.namespace, JSON.stringify(data)],
      )
    ).rows[0].value;
  }
  close() {
    return this.pool.end();
  }
}
