// The 404 for an address that matches no page. The app has several root
// layouts (see root-shell.tsx), so this page draws its own document.
import type { Metadata } from "next";
import { NotFoundBody } from "@/components/not-found-body";
import { rootMetadata } from "@/lib/root-meta";
import { RootShell } from "./root-shell";

export const metadata: Metadata = rootMetadata();

export default function GlobalNotFound() {
  return (
    <RootShell lang="en">
      <NotFoundBody />
    </RootShell>
  );
}
