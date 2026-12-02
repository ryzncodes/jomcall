"use client";
import type { ReactNode } from "react";
import { HOSTED } from "@/lib/hosted";
import { useWords } from "../state";

// A polite live region that is always in the page, so a sentence put into
// it is announced. A region that only appears together with its sentence
// is not announced by every screen reader. Empty, it takes no space.
export function Live({ children }: { children?: ReactNode }) {
  return (
    <div className="agent-live" role="status" aria-live="polite">
      {children}
    </div>
  );
}

// The "Saved." line of a row form, inside an always-present live region so
// it is announced; errors stay in Notice (role="alert").
export function LiveSaved({ saved }: { saved?: boolean }) {
  const w = useWords();
  return (
    <Live>
      {saved && (
        <p className="core-success">
          {w(
            HOSTED ? "Saved." : "Saved to local workspace.",
            HOSTED ? "Disimpan." : "Disimpan dalam ruang kerja setempat.",
          )}
        </p>
      )}
    </Live>
  );
}
