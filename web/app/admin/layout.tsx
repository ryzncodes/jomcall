import type { Metadata } from "next";
import { rootMetadata } from "@/lib/root-meta";
import { RootShell } from "../root-shell";
import "./platform-admin.css";
// One of several root layouts (see root-shell.tsx). Only the hosted
// jomcall.com site may be indexed (see rootMetadata); /admin never is.
export const metadata: Metadata = rootMetadata();
export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return <RootShell lang="en">{children}</RootShell>;
}
