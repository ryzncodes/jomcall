import { test } from "node:test";
import assert from "node:assert/strict";
import { createSettingsSync } from "../../web/components/core/agent/settings-sync.ts";
import { voiceFor } from "../../packages/contracts/src/voices.ts";
import type { AgentSettings } from "../../packages/contracts/src/core.ts";

class Conflict extends Error {}
const base: AgentSettings = {
  name: "Aina",
  languages: ["ms", "en"],
  manglish: true,
  greeting: "Hai",
  instructions: "",
  aiDisclosure: "AI",
  recordingEnabled: false,
  recordingDisclosure: "",
  voicePreference: voiceFor(""),
};

function setup(opts: {
  send?: (s: AgentSettings, rev: number) => Promise<number>;
  server?: () => AgentSettings;
}) {
  const sent: AgentSettings[] = [];
  const events = { conflicts: 0 };
  const sync = createSettingsSync({
    initial: base,
    revision: 1,
    newKey: () => "k",
    isConflict: (e) => e instanceof Conflict,
    isLost: () => false,
    wait: async () => {},
    send: async (s, rev) => {
      sent.push(s);
      return opts.send ? opts.send(s, rev) : rev + 1;
    },
    read: async () => ({ revision: 7, settings: opts.server?.() ?? base }),
    onChange: () => {},
    onConflict: () => {
      events.conflicts++;
    },
  });
  return { sync, sent, events };
}

test("a 409 whose server draft equals what was sent is no conflict", async () => {
  const edited = { ...base, greeting: "Selamat" };
  const t = setup({
    send: async () => {
      throw new Conflict();
    },
    server: () => edited,
  });
  t.sync.change({ greeting: "Selamat" });
  t.sync.flush();
  await t.sync.queue.idle();
  assert.equal(t.events.conflicts, 0);
  assert.equal(t.sync.status(), "saved");
  assert.equal(t.sync.unsaved(), false);
  assert.equal(t.sync.queue.revision(), 7);
});

test("a 409 with a different server draft reports a conflict", async () => {
  const t = setup({
    send: async () => {
      throw new Conflict();
    },
    server: () => ({ ...base, name: "Other" }),
  });
  t.sync.change({ greeting: "Selamat" });
  t.sync.flush();
  await t.sync.queue.idle();
  assert.equal(t.events.conflicts, 1);
  assert.equal(t.sync.status(), "conflict");
  assert.equal(t.sync.settings().name, "Other");
  assert.equal(t.sync.settings().greeting, "Hai");
});

test("after an error the edit is still unsaved and a flush sends it again", async () => {
  let fail = true;
  const t = setup({
    send: async (_s, rev) => {
      if (fail) throw new Error("boom");
      return rev + 1;
    },
  });
  t.sync.change({ greeting: "Selamat" });
  t.sync.flush();
  await t.sync.queue.idle();
  assert.equal(t.sync.status(), "error");
  assert.equal(t.sync.unsaved(), true);
  fail = false;
  t.sync.flush();
  await t.sync.queue.idle();
  assert.equal(t.sent.length, 2);
  assert.equal(t.sync.status(), "saved");
  assert.equal(t.sync.unsaved(), false);
});

test("after a successful save nothing is unsaved", async () => {
  const t = setup({});
  t.sync.change({ greeting: "Selamat" });
  assert.equal(t.sync.unsaved(), true);
  t.sync.flush();
  await t.sync.queue.idle();
  assert.equal(t.sync.unsaved(), false);
  assert.equal(t.sync.status(), "saved");
});

test("waiting for the queue does not hang after an error", async () => {
  const t = setup({
    send: async () => {
      throw new Error("boom");
    },
  });
  t.sync.change({ greeting: "x" });
  t.sync.flush();
  await t.sync.queue.idle();
  await t.sync.settled();
});

test("an empty name is not sent and stays unsaved", async () => {
  const t = setup({});
  t.sync.change({ name: "" });
  t.sync.flush();
  await t.sync.queue.idle();
  assert.equal(t.sent.length, 0);
  assert.deepEqual(t.sync.invalid(), ["name"]);
  assert.equal(t.sync.unsaved(), true);
});

test("while a save is in flight it is unsaved but nothing is waiting", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const t = setup({
    send: async (_s, rev) => {
      await gate;
      return rev + 1;
    },
  });
  t.sync.change({ greeting: "Selamat" });
  t.sync.flush();
  assert.equal(t.sync.status(), "saving");
  assert.equal(t.sync.dirty(), false);
  assert.equal(t.sync.unsaved(), true);
  release();
  await t.sync.queue.idle();
  assert.equal(t.sync.unsaved(), false);
});

test("tabbing to the next field keeps the first field's text through a conflict", async () => {
  const server = { ...base, instructions: "Orang lain" };
  const t = setup({
    send: async () => {
      throw new Conflict();
    },
    server: () => server,
  });
  t.sync.setFocused("name");
  t.sync.change({ name: "Aina Baru" });
  t.sync.blur("name");
  t.sync.setFocused("greeting");
  await t.sync.queue.idle();
  assert.equal(t.events.conflicts, 1);
  assert.equal(t.sync.settings().name, "Aina Baru");
  assert.equal(t.sync.settings().instructions, "Orang lain");
  assert.equal(t.sync.unsaved(), true);
});

test("a field focused again during its own send is not released when the queue goes idle", async () => {
  let calls = 0;
  const server = { ...base, greeting: "Orang lain" };
  const t = setup({
    send: async (_s, rev) => {
      if (++calls === 2) throw new Conflict();
      return rev + 1;
    },
    server: () => server,
  });
  t.sync.setFocused("name");
  t.sync.change({ name: "A" });
  t.sync.blur("name");
  t.sync.setFocused("name");
  await t.sync.queue.idle();
  t.sync.change({ name: "AB" });
  t.sync.flush();
  await t.sync.queue.idle();
  assert.equal(t.events.conflicts, 1);
  assert.equal(t.sync.settings().name, "AB");
});

test("a blurred field is released once its send settles", async () => {
  let calls = 0;
  const server = { ...base, name: "Lain" };
  const t = setup({
    send: async (_s, rev) => {
      if (++calls === 2) throw new Conflict();
      return rev + 1;
    },
    server: () => server,
  });
  t.sync.change({ name: "A" });
  t.sync.blur("name");
  await t.sync.queue.idle();
  t.sync.change({ greeting: "G" });
  t.sync.flush();
  await t.sync.queue.idle();
  // name was settled, so the server's copy wins for it; greeting is not kept either.
  assert.equal(t.sync.settings().name, "Lain");
});

test("while held nothing is typed or sent; a failed reload keeps the hold", async () => {
  let readFails = true;
  const { sync, sent } = (() => {
    const sent: AgentSettings[] = [];
    const sync = createSettingsSync({
      initial: base,
      revision: 1,
      newKey: () => "k",
      isConflict: (e) => e instanceof Conflict,
      isLost: () => false,
      wait: async () => {},
      send: async (s, rev) => {
        sent.push(s);
        return rev + 1;
      },
      read: async () => {
        if (readFails) throw new Error("offline");
        return { revision: 9, settings: { ...base, instructions: "Pulih" } };
      },
      onChange: () => {},
      onConflict: () => {},
    });
    return { sync, sent };
  })();
  sync.hold();
  sync.change({ greeting: "Taip semasa pulih" });
  sync.flush();
  await sync.queue.idle();
  assert.equal(sync.settings().greeting, base.greeting);
  assert.equal(sent.length, 0);
  await assert.rejects(() => sync.reload());
  assert.equal(sync.held(), true);
  assert.equal(sync.reloadFailed(), true);
  sync.change({ greeting: "Masih ditahan" });
  sync.flush();
  await sync.queue.idle();
  assert.equal(sent.length, 0);
  readFails = false;
  await sync.reload();
  assert.equal(sync.held(), false);
  assert.equal(sync.reloadFailed(), false);
  assert.equal(sync.settings().instructions, "Pulih");
  sync.change({ greeting: "Selepas pulih" });
  sync.flush();
  await sync.queue.idle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.instructions, "Pulih");
  assert.equal(sent[0]!.greeting, "Selepas pulih");
});

test("release after a failed restore lets edits through again", async () => {
  const t = setup({});
  t.sync.hold();
  t.sync.release();
  t.sync.change({ greeting: "Baru" });
  t.sync.flush();
  await t.sync.queue.idle();
  assert.equal(t.sent.length, 1);
});

test("reload takes the server draft as local and saved", async () => {
  const server = { ...base, instructions: "Dipulihkan" };
  const t = setup({ server: () => server });
  t.sync.change({ greeting: "Tidak dihantar" });
  await t.sync.reload();
  assert.equal(t.sync.settings().instructions, "Dipulihkan");
  assert.equal(t.sync.settings().greeting, base.greeting);
  assert.equal(t.sync.unsaved(), false);
  assert.equal(t.sync.dirty(), false);
});

test("a blurred field nothing was typed in takes the server's value after a conflict", async () => {
  const server = { ...base, name: "Orang lain" };
  const t = setup({
    send: async () => {
      throw new Conflict();
    },
    server: () => server,
  });
  t.sync.setFocused("greeting");
  t.sync.change({ greeting: "Taip" });
  t.sync.setFocused("name");
  t.sync.blur("name");
  t.sync.setFocused("greeting");
  t.sync.flush();
  await t.sync.queue.idle();
  assert.equal(t.sync.settings().name, "Orang lain");
  assert.equal(t.sync.settings().greeting, "Taip");
});

test("a focused field equal to the saved value takes the server's value after a conflict", async () => {
  const server = { ...base, name: "Orang lain" };
  const t = setup({
    send: async () => {
      throw new Conflict();
    },
    server: () => server,
  });
  t.sync.change({ greeting: "Taip" });
  t.sync.setFocused("name");
  t.sync.flush();
  await t.sync.queue.idle();
  assert.equal(t.sync.settings().name, "Orang lain");
});

function restoreSetup(opts: { send?: () => Promise<number>; readFails?: () => boolean }) {
  const sent: AgentSettings[] = [];
  const sync = createSettingsSync({
    initial: base,
    revision: 1,
    newKey: () => "k",
    isConflict: (e) => e instanceof Conflict,
    isLost: () => false,
    wait: async () => {},
    send: async (s, rev) => {
      sent.push(s);
      return opts.send ? opts.send() : rev + 1;
    },
    read: async () => {
      if (opts.readFails?.()) throw new Error("offline");
      return { revision: 9, settings: { ...base, instructions: "Pulih" } };
    },
    onChange: () => {},
    onConflict: () => {},
  });
  return { sync, sent };
}

test("a restore does not start when the flushed edit fails, and nothing stays locked", async () => {
  const { sync } = restoreSetup({
    send: async () => {
      throw new Error("500");
    },
  });
  sync.change({ greeting: "Belum disimpan" });
  let ran = false;
  const r = await sync.restore(async () => {
    ran = true;
  });
  assert.equal(r, "unsaved");
  assert.equal(ran, false);
  assert.equal(sync.held(), false);
  sync.change({ greeting: "Lagi" });
  assert.equal(sync.settings().greeting, "Lagi");
});

test("a restore sends the waiting edit first, holds while it runs, then reads the draft back", async () => {
  const { sync, sent } = restoreSetup({});
  sync.change({ greeting: "Dahulu" });
  let heldDuring = false;
  const r = await sync.restore(async () => {
    heldDuring = sync.held();
    sync.change({ greeting: "Ditolak" });
  });
  assert.equal(r, "restored");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.greeting, "Dahulu");
  assert.equal(heldDuring, true);
  assert.equal(sync.held(), false);
  assert.equal(sync.settings().instructions, "Pulih");
  assert.equal(sync.settings().greeting, base.greeting);
});

test("a restore that fails releases the hold and rejects", async () => {
  const { sync } = restoreSetup({});
  await assert.rejects(
    sync.restore(async () => {
      throw new Error("500");
    }),
  );
  assert.equal(sync.held(), false);
});

test("a restore whose reload fails keeps the hold with reloadFailed for a retry", async () => {
  let fail = true;
  const { sync } = restoreSetup({ readFails: () => fail });
  const r = await sync.restore(async () => {});
  assert.equal(r, "reloadFailed");
  assert.equal(sync.held(), true);
  assert.equal(sync.reloadFailed(), true);
  fail = false;
  await sync.reload();
  assert.equal(sync.held(), false);
});

test("a restore whose job failed with a 500 can be tried again", async () => {
  const { sync } = restoreSetup({});
  await assert.rejects(
    sync.restore((raw) =>
      raw.push({
        run: async () => {
          throw new Error("500");
        },
      }),
    ),
  );
  assert.equal(sync.held(), false);
  assert.equal(sync.status(), "error");
  const again = await sync.restore((raw) =>
    raw.push({ run: async () => raw.revision() + 1 }),
  );
  assert.equal(again, "restored");
});

test("a restore whose job conflicted can be tried again", async () => {
  const { sync } = restoreSetup({});
  await assert.rejects(
    sync.restore((raw) =>
      raw.push({
        run: async () => {
          throw new Conflict();
        },
      }),
    ),
  );
  assert.equal(sync.status(), "conflict");
  const again = await sync.restore((raw) =>
    raw.push({ run: async () => raw.revision() + 1 }),
  );
  assert.equal(again, "restored");
});

test("an earlier failed non-settings job does not block a restore", async () => {
  const { sync } = restoreSetup({});
  await sync.queue
    .push({
      run: async () => {
        throw new Error("500");
      },
    })
    .catch(() => {});
  assert.equal(sync.status(), "error");
  const r = await sync.restore((raw) =>
    raw.push({ run: async () => raw.revision() + 1 }),
  );
  assert.equal(r, "restored");
});

test("a failure during the restore's own flush still refuses it", async () => {
  const { sync } = restoreSetup({
    send: async () => {
      throw new Error("500");
    },
  });
  sync.change({ greeting: "Belum" });
  assert.equal(await sync.restore(async () => {}), "unsaved");
  assert.equal(sync.held(), false);
});

test("other writes are refused while a restore holds the page, the restore's own write goes through", async () => {
  let fail = true;
  const { sync } = restoreSetup({ readFails: () => fail });
  let refusedDuring: unknown;
  let restoreWrote = false;
  const r = await sync.restore(async (raw) => {
    await sync.queue
      .push({ run: async () => sync.queue.revision() + 1 })
      .catch((e) => {
        refusedDuring = e;
      });
    await raw.push({
      run: async () => {
        restoreWrote = true;
        return raw.revision() + 1;
      },
    });
  });
  assert.equal(r, "reloadFailed");
  assert.equal(restoreWrote, true);
  assert.ok(refusedDuring instanceof Error);
  assert.equal((refusedDuring as Error).message, "RESTORE_IN_PROGRESS");
  // The draft was not read back yet: still refused.
  await assert.rejects(
    sync.queue.push({ run: async () => sync.queue.revision() + 1 }),
    /RESTORE_IN_PROGRESS/,
  );
  fail = false;
  await sync.reload();
  let ran = false;
  await sync.queue.push({
    run: async () => {
      ran = true;
      return sync.queue.revision() + 1;
    },
  });
  assert.equal(ran, true);
});

test("the page's queue passes idle, pending, revision and last through", async () => {
  const { sync } = restoreSetup({});
  assert.equal(sync.queue.pending(), false);
  assert.equal(sync.queue.revision(), 1);
  const p = sync.queue.push({ run: async () => 4 });
  assert.equal(sync.queue.pending(), true);
  assert.ok(sync.queue.last());
  await sync.queue.idle();
  await p;
  assert.equal(sync.queue.revision(), 4);
});
