import { mode } from "@/lib/server/config";
import { Experience } from "@/components/experience";
import { pageTitle } from "@/lib/page-title";
// Local and hosted builds show the callback workflows here; the mock
// preview keeps its sample outbound screen.
export const generateMetadata =
  mode() === "mock" ? pageTitle("Follow-up", "Susulan") : pageTitle("Callbacks", "Panggilan balik");
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const p = await searchParams;
  return (
    <Experience
      mode={mode()}
      locale={p.lang === "ms" ? "ms" : "en"}
      initialTheme={p.theme === "dark" ? "dark" : "light"}
      screen="outbound"
    />
  );
}
