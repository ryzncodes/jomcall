import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { mode } from "@/lib/server/config";
import { Experience } from "@/components/experience";
import { AdminApp } from "@/components/admin/admin-app";
import { pageTitle } from "@/lib/page-title";
import { adminAccess } from "@/lib/server/admin-api";
import { AppError } from "../../../packages/contracts/src/index.ts";
export const generateMetadata = pageTitle("Operations", "Operasi", {
  robots: { index: false, follow: false },
});
export const dynamic = "force-dynamic";
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const p = await searchParams;
  // The mock preview keeps its sample screen.
  if (mode() === "mock")
    return (
      <Experience
        mode={mode()}
        locale={p.lang === "ms" ? "ms" : "en"}
        initialTheme={p.theme === "dark" ? "dark" : "light"}
        screen="platform"
      />
    );
  // Local and hosted: only a platform operator gets the page. A signed-in
  // person who is not one gets the ordinary 404. A signed-out or expired
  // session gets the client shell, which refreshes the session once and
  // shows the same 404 if that fails, so the page never says it exists.
  const h = await headers();
  try {
    await adminAccess(
      new Request("http://admin.invalid/admin", {
        headers: { cookie: h.get("cookie") ?? "" },
      }),
    );
  } catch (e) {
    if (!(e instanceof AppError && e.status === 401)) notFound();
  }
  return <AdminApp />;
}
