"use client";
import { useEffect, useState } from "react";
import { useWords } from "../state";
import { LocalAgentTest } from "../agent-test";
import { useAgentPage } from "./store";

// Wide enough for the 640 px page, the sidebar and a test panel beside it.
const WIDE = "(min-width: 1280px)";

export function useWide(): boolean {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const m = matchMedia(WIDE);
    const read = () => setWide(m.matches);
    read();
    m.addEventListener("change", read);
    return () => m.removeEventListener("change", read);
  }, []);
  return wide;
}

// The test panel beside the agent page on a wide screen. It opens on the
// draft; before a test starts, waiting edits and hours are sent so the
// test runs on what the owner sees. On a phone it is not mounted: "Try it"
// opens the test page.
export function SideTest() {
  const w = useWords(),
    page = useAgentPage();
  const [open, setOpen] = useState(true);
  return (
    <aside className="agent-side" aria-labelledby="agent-side-h">
      <div className="agent-side-head">
        <h2 id="agent-side-h">{w("Try your agent", "Cuba ejen anda")}</h2>
        <button
          type="button"
          className="agent-mini"
          aria-expanded={open}
          aria-controls="agent-side-body"
          onClick={() => setOpen(!open)}
        >
          {open ? w("Hide", "Sembunyi") : w("Show", "Papar")}
        </button>
      </div>
      <div id="agent-side-body" hidden={!open}>
        {open && (
          <LocalAgentTest
            heading={false}
            startOn="draft"
            resume={false}
            beforeStart={async () => {
              page.flush();
              await Promise.all([page.queue.idle(), page.hours.settled()]);
            }}
          />
        )}
      </div>
    </aside>
  );
}
