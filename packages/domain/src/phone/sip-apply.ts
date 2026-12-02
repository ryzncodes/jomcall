// Creates the LiveKit SIP inbound trunk and dispatch rule when they are
// missing, with the same shape livekitSipConfig writes to files. A
// self-hosted LiveKit keeps both only in its message bus (Valkey). The hosted
// Compose file keeps Valkey's data on a volume, so a restart keeps them; when
// that volume is lost (a new server, `docker compose down -v`) calls are
// rejected until this runs again. It never changes or deletes what it finds.
import {
  PHONE_AGENT_NAME,
  PHONE_DISPATCH_METADATA,
  PHONE_ROOM_PREFIX,
  livekitSipConfig,
} from "./sip-config.ts";

export const SIP_TRUNK_NAME = "jomcall-inbound";

// The part of livekit-server-sdk's SipClient this needs.
export type SipApi = {
  listSipInboundTrunk(): Promise<
    {
      sipTrunkId: string;
      name: string;
      numbers: string[];
      allowedAddresses?: string[];
    }[]
  >;
  createSipInboundTrunk(
    name: string,
    numbers: string[],
    opts: { allowedAddresses: string[] },
  ): Promise<{ sipTrunkId: string }>;
  listSipDispatchRule(): Promise<
    { sipDispatchRuleId: string; trunkIds: string[] }[]
  >;
  createSipDispatchRule(
    rule: { type: "callee"; roomPrefix: string; randomize: boolean },
    opts: {
      name: string;
      trunkIds: string[];
      hidePhoneNumber: boolean;
      roomConfig: unknown;
    },
  ): Promise<{ sipDispatchRuleId: string }>;
};

export type SipApplyResult = {
  trunkId: string;
  ruleId: string;
  created: { trunk: boolean; rule: boolean };
};

// roomConfig builds the SDK's RoomConfiguration from the agent name and its
// metadata; it is passed in so this file needs no protocol classes.
export async function ensureSipConfig(
  api: SipApi,
  input: { numbers: string[]; allowedAddresses: string[] },
  roomConfig: (agentName: string, metadata: string) => unknown,
): Promise<SipApplyResult> {
  // Same checks as the file generator: E.164 numbers, at least one address.
  const numbers = livekitSipConfig(input).inboundTrunk.trunk
    .numbers as string[];
  // A trunk that already answers every number asked for counts as found,
  // even when it holds more (phone-provision adds numbers to it one at a
  // time), so a repeat run with only some of the numbers changes nothing.
  const covers = (a: string[]) => numbers.every((n) => a.includes(n));
  const trunks = (await api.listSipInboundTrunk()).filter(
    (t) => t.name === SIP_TRUNK_NAME,
  );
  let trunk = trunks.find((t) => covers(t.numbers));
  // A trunk of ours missing a number asked for is left for a person to
  // decide on: adding it is phone-provision's job, never this one's.
  if (!trunk && trunks.length) throw Error("TRUNK_NUMBERS_DIFFER");
  const createdTrunk = !trunk;
  if (!trunk)
    trunk = {
      ...(await api.createSipInboundTrunk(SIP_TRUNK_NAME, numbers, {
        allowedAddresses: input.allowedAddresses,
      })),
      name: SIP_TRUNK_NAME,
      numbers,
    };
  const trunkId = trunk.sipTrunkId;
  let rule = (await api.listSipDispatchRule()).find((r) =>
    r.trunkIds.includes(trunkId),
  );
  const createdRule = !rule;
  if (!rule)
    rule = {
      ...(await api.createSipDispatchRule(
        { type: "callee", roomPrefix: PHONE_ROOM_PREFIX, randomize: true },
        {
          name: SIP_TRUNK_NAME,
          trunkIds: [trunkId],
          hidePhoneNumber: false,
          roomConfig: roomConfig(PHONE_AGENT_NAME, PHONE_DISPATCH_METADATA),
        },
      )),
      trunkIds: [trunkId],
    };
  return {
    trunkId,
    ruleId: rule.sipDispatchRuleId,
    created: { trunk: createdTrunk, rule: createdRule },
  };
}

export type SipConfigListing = {
  trunks: { id: string; numbers: string[]; allowedAddresses: string[] }[];
  rules: { id: string; trunkIds: string[] }[];
};

// Read only: our trunks (numbers and carrier address ranges, sorted) and the
// dispatch rules that point at them. Print this before anything that could
// recreate Valkey's data, so the same lists can be given back to
// ensureSipConfig. Holds no key or password.
export async function describeSipConfig(api: SipApi): Promise<SipConfigListing> {
  const trunks = (await api.listSipInboundTrunk())
    .filter((t) => t.name === SIP_TRUNK_NAME)
    .map((t) => ({
      id: t.sipTrunkId,
      numbers: [...t.numbers].sort(),
      allowedAddresses: [...(t.allowedAddresses ?? [])].sort(),
    }));
  const ids = new Set(trunks.map((t) => t.id));
  const rules = (await api.listSipDispatchRule())
    .filter((r) => r.trunkIds.some((id) => ids.has(id)))
    .map((r) => ({ id: r.sipDispatchRuleId, trunkIds: r.trunkIds }));
  return { trunks, rules };
}
