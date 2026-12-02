import test from "node:test";
import assert from "node:assert/strict";
import { toE164 } from "../../packages/domain/src/phone/numbers.ts";
import { isAffirmative } from "../../packages/domain/src/phone/readback.ts";
import { livekitSipConfig } from "../../packages/domain/src/phone/sip-config.ts";
import { describeSipConfig, ensureSipConfig, type SipApi } from "../../packages/domain/src/phone/sip-apply.ts";
import {
  telephonyConfig,
  telephonyReadiness,
  checkSipConfig,
  sipConfigProblem,
} from "../../packages/domain/src/phone/telephony.ts";

test("provider number shapes normalise to E.164; withheld IDs give null", () => {
  assert.equal(toE164("+60312345678"), "+60312345678");
  assert.equal(toE164("60312345678"), "+60312345678");
  assert.equal(toE164("0312345678"), "+60312345678");
  assert.equal(toE164("sip:+60123456789@example.invalid"), "+60123456789");
  assert.equal(toE164("anonymous"), null);
  assert.equal(toE164(""), null);
  assert.equal(toE164(undefined), null);
});

test("a plain yes in BM, English, Manglish and Mandarin; any no wins", () => {
  for (const yes of ["Ya", "ya betul", "Boleh", "ok lah", "Yes please", "correct", "好的", "对", "可以"])
    assert.equal(isAffirmative(yes), true, yes);
  for (const no of ["tak", "Ya tapi tak boleh pukul 9", "bukan esok", "no", "wait", "不对", "不要", "esok pukul sepuluh", ""])
    assert.equal(isAffirmative(no), false, no);
});

test("the SIP config uses a callee rule, never the caller's number in room names", () => {
  const c = livekitSipConfig({ numbers: ["+60312345678", "+60312345678"], allowedAddresses: ["203.0.113.10"] });
  assert.deepEqual(c.inboundTrunk.trunk.numbers, ["+60312345678"]);
  const rule = c.dispatchRule.dispatch_rule as any;
  assert.deepEqual(rule.rule, { dispatch_rule_callee: { room_prefix: "call-", randomize: true } });
  assert.equal(rule.hide_phone_number, false);
  assert.deepEqual(rule.room_config.agents, [{ agent_name: "jomcall-voice", metadata: '{"channel":"phone"}' }]);
  assert.ok(!JSON.stringify(c).includes("auth_password"));
  assert.throws(() => livekitSipConfig({ numbers: ["+60312345678"] }), /TRUNK_NEEDS_ADDRESSES_OR_USERNAME/);
  assert.throws(() => livekitSipConfig({ numbers: [], authUsername: "x" }), /NO_PHONE_NUMBERS/);
  assert.throws(() => livekitSipConfig({ numbers: ["0312345678"], authUsername: "x" }), /INVALID_PHONE_NUMBER/);
});

test("telephony is off by default and names what is missing, never a value", () => {
  assert.equal(telephonyConfig({}).config, null);
  const r = telephonyReadiness({ JOMCALL_TELEPHONY_PROVIDER: "livekit_sip", LIVEKIT_API_SECRET: "s3cret" });
  assert.equal(r.configured, false);
  assert.ok(!r.reason!.includes("s3cret"));
  assert.match(r.reason!, /JOMCALL_VOICE_PROVIDER=hosted/);
  const on = telephonyConfig({
    JOMCALL_TELEPHONY_PROVIDER: "livekit_sip",
    JOMCALL_VOICE_PROVIDER: "hosted",
    LIVEKIT_URL: "ws://127.0.0.1:54630",
    LIVEKIT_API_KEY: "k",
    LIVEKIT_API_SECRET: "s",
  }).config!;
  assert.equal(on.maxConcurrent, 1);
  assert.equal(on.capSeconds, 600);
  assert.equal(on.transferUri, "tel:{e164}");
  assert.throws(() => telephonyConfig({ JOMCALL_TELEPHONY_PROVIDER: "twilio" }), /TELEPHONY_PROVIDER_INVALID/);
});

function fakeSip() {
  const trunks: { sipTrunkId: string; name: string; numbers: string[]; allowed: string[]; allowedAddresses: string[] }[] = [];
  const rules: { sipDispatchRuleId: string; trunkIds: string[]; rule: unknown; opts: any }[] = [];
  const api: SipApi = {
    listSipInboundTrunk: async () => trunks,
    createSipInboundTrunk: async (name, numbers, opts) => {
      const t = { sipTrunkId: "ST_" + (trunks.length + 1), name, numbers, allowed: opts.allowedAddresses, allowedAddresses: opts.allowedAddresses };
      trunks.push(t);
      return t;
    },
    listSipDispatchRule: async () => rules,
    createSipDispatchRule: async (rule, opts) => {
      const r = { sipDispatchRuleId: "SDR_" + (rules.length + 1), trunkIds: opts.trunkIds, rule, opts };
      rules.push(r);
      return r;
    },
  };
  return { api, trunks, rules };
}
const room = (agentName: string, metadata: string) => ({ agentName, metadata });

test("the SIP trunk and dispatch rule are created once and found the second time", async () => {
  const f = fakeSip();
  const input = { numbers: ["+60312345678"], allowedAddresses: ["203.0.113.8/30"] };
  const first = await ensureSipConfig(f.api, input, room);
  assert.deepEqual(first, { trunkId: "ST_1", ruleId: "SDR_1", created: { trunk: true, rule: true } });
  assert.deepEqual(f.trunks[0].allowed, ["203.0.113.8/30"]);
  assert.deepEqual(f.rules[0].rule, { type: "callee", roomPrefix: "call-", randomize: true });
  assert.equal(f.rules[0].opts.hidePhoneNumber, false);
  assert.deepEqual(f.rules[0].opts.roomConfig, { agentName: "jomcall-voice", metadata: '{"channel":"phone"}' });
  const second = await ensureSipConfig(f.api, input, room);
  assert.deepEqual(second, { trunkId: "ST_1", ruleId: "SDR_1", created: { trunk: false, rule: false } });
  assert.equal(f.trunks.length, 1);
  assert.equal(f.rules.length, 1);
});

test("a missing dispatch rule is added to a trunk that is already there", async () => {
  const f = fakeSip();
  const input = { numbers: ["+60312345678"], allowedAddresses: ["203.0.113.8/30"] };
  await ensureSipConfig(f.api, input, room);
  f.rules.length = 0;
  const again = await ensureSipConfig(f.api, input, room);
  assert.deepEqual(again.created, { trunk: false, rule: true });
  assert.equal(f.trunks.length, 1);
});

test("a trunk of ours with other numbers is never changed, and an open trunk is refused", async () => {
  const f = fakeSip();
  await ensureSipConfig(f.api, { numbers: ["+60312345678"], allowedAddresses: ["203.0.113.8/30"] }, room);
  await assert.rejects(
    ensureSipConfig(f.api, { numbers: ["+60387654321"], allowedAddresses: ["203.0.113.8/30"] }, room),
    /TRUNK_NUMBERS_DIFFER/,
  );
  assert.equal(f.trunks.length, 1);
  await assert.rejects(
    ensureSipConfig(fakeSip().api, { numbers: ["+60312345678"], allowedAddresses: [] }, room),
    /TRUNK_NEEDS_ADDRESSES_OR_USERNAME/,
  );
});

test("repeat runs with numbers in another order or repeated create nothing", async () => {
  const f = fakeSip();
  const allowed = ["203.0.113.8/30"];
  await ensureSipConfig(f.api, { numbers: ["+60387654321", "+60312345678"], allowedAddresses: allowed }, room);
  assert.deepEqual(f.trunks[0].numbers, ["+60312345678", "+60387654321"]);
  for (const numbers of [
    ["+60312345678", "+60387654321"],
    ["+60387654321", "+60312345678"],
    ["+60387654321", "+60312345678", "+60387654321"],
  ]) {
    const again = await ensureSipConfig(f.api, { numbers, allowedAddresses: allowed }, room);
    assert.deepEqual(again, { trunkId: "ST_1", ruleId: "SDR_1", created: { trunk: false, rule: false } });
  }
  assert.equal(f.trunks.length, 1);
  assert.equal(f.rules.length, 1);
});

test("a trunk grown by phone-provision is found for any of its numbers and never changed", async () => {
  const f = fakeSip();
  const allowed = ["203.0.113.8/30"];
  await ensureSipConfig(f.api, { numbers: ["+60312345678"], allowedAddresses: allowed }, room);
  // phone-provision adds a second number to the same trunk.
  f.trunks[0].numbers = ["+60312345678", "+60387654321"];
  const subset = await ensureSipConfig(f.api, { numbers: ["+60387654321"], allowedAddresses: allowed }, room);
  assert.deepEqual(subset.created, { trunk: false, rule: false });
  // The rule is lost on its own: it comes back on the grown trunk.
  f.rules.length = 0;
  const rule = await ensureSipConfig(f.api, { numbers: ["+60312345678"], allowedAddresses: allowed }, room);
  assert.deepEqual(rule, { trunkId: "ST_1", ruleId: "SDR_1", created: { trunk: false, rule: true } });
  assert.deepEqual(f.trunks[0].numbers, ["+60312345678", "+60387654321"]);
  // A number the trunk lacks is still refused, not added.
  await assert.rejects(
    ensureSipConfig(f.api, { numbers: ["+60312345678", "+60355550000"], allowedAddresses: allowed }, room),
    /TRUNK_NUMBERS_DIFFER/,
  );
  assert.equal(f.trunks.length, 1);
  assert.deepEqual(f.trunks[0].numbers, ["+60312345678", "+60387654321"]);
});

test("after the message bus loses everything, the listed numbers rebuild one trunk and one rule", async () => {
  const f = fakeSip();
  const allowed = ["203.0.113.8/30", "198.51.100.0/24"];
  await ensureSipConfig(f.api, { numbers: ["+60312345678"], allowedAddresses: allowed }, room);
  f.trunks[0].numbers = ["+60387654321", "+60312345678"];
  const before = await describeSipConfig(f.api);
  assert.deepEqual(before, {
    trunks: [{ id: "ST_1", numbers: ["+60312345678", "+60387654321"], allowedAddresses: ["198.51.100.0/24", "203.0.113.8/30"] }],
    rules: [{ id: "SDR_1", trunkIds: ["ST_1"] }],
  });
  f.trunks.length = 0;
  f.rules.length = 0;
  assert.deepEqual(await describeSipConfig(f.api), { trunks: [], rules: [] });
  const t = before.trunks[0];
  const rebuilt = await ensureSipConfig(f.api, { numbers: t.numbers, allowedAddresses: t.allowedAddresses }, room);
  assert.deepEqual(rebuilt.created, { trunk: true, rule: true });
  const again = await ensureSipConfig(f.api, { numbers: t.numbers, allowedAddresses: t.allowedAddresses }, room);
  assert.deepEqual(again.created, { trunk: false, rule: false });
  assert.equal(f.trunks.length, 1);
  assert.equal(f.rules.length, 1);
  assert.deepEqual((await describeSipConfig(f.api)).trunks[0].numbers, t.numbers);
});

test("the listing leaves out trunks and rules that are not JomCall's", async () => {
  const f = fakeSip();
  await f.api.createSipInboundTrunk("someone-else", ["+60311112222"], { allowedAddresses: ["192.0.2.1/32"] });
  await f.api.createSipDispatchRule(
    { type: "callee", roomPrefix: "x-", randomize: true },
    { name: "other", trunkIds: ["ST_1"], hidePhoneNumber: false, roomConfig: null },
  );
  assert.deepEqual(await describeSipConfig(f.api), { trunks: [], rules: [] });
});

test("a missing SIP trunk or dispatch rule is named, and the check never throws", async () => {
  assert.equal(sipConfigProblem({ trunks: 0, rules: 0 }), "NO_SIP_TRUNK");
  assert.equal(sipConfigProblem({ trunks: 1, rules: 0 }), "NO_DISPATCH_RULE");
  assert.equal(sipConfigProblem({ trunks: 1, rules: 1 }), null);
  const lines: string[] = [];
  const state = { problem: null as string | null };
  let count = { trunks: 1, rules: 1 };
  const read = async () => count;
  await checkSipConfig(read, (l) => lines.push(l), state);
  assert.equal(lines.length, 0); // present from the start: nothing to say
  count = { trunks: 0, rules: 0 };
  await checkSipConfig(read, (l) => lines.push(l), state);
  await checkSipConfig(read, (l) => lines.push(l), state);
  assert.deepEqual(lines, [
    "PHONE_SIP_CONFIG_MISSING reason=NO_SIP_TRUNK",
    "PHONE_SIP_CONFIG_MISSING reason=NO_SIP_TRUNK",
  ]);
  count = { trunks: 1, rules: 1 };
  await checkSipConfig(read, (l) => lines.push(l), state);
  await checkSipConfig(read, (l) => lines.push(l), state);
  assert.equal(lines.at(-1), "PHONE_SIP_CONFIG_OK");
  assert.equal(lines.length, 3); // said once on recovery
  await checkSipConfig(async () => { throw Error("secret-in-message"); }, (l) => lines.push(l), state);
  assert.equal(lines.at(-1), "PHONE_SIP_CONFIG_CHECK_FAILED");
  assert.ok(!lines.join(" ").includes("secret"));
});
