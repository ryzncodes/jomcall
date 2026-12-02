"use client";
import type { ReactNode } from "react";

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
