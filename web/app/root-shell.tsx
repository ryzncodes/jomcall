// The document every page is drawn in. The app has several root layouts so
// the HTML itself carries the right `lang`: `(public)` and every product page
// say English, `ms` says Bahasa Melayu. Each root layout renders this shell
// and exports `metadata = rootMetadata()`; the CSS order here is the order
// every page gets.
import "./globals.css";
import "./product.css";
import "./crm.css";
import "./operations.css";
import "./services.css";
import "./admin.css";
import "./remaining.css";
import "./navigation.css";
import "./core.css";
import "./public.css";
import { PRE_PAINT_SCRIPT } from "@/lib/theme-script";

export function RootShell({
  lang,
  children,
}: Readonly<{ lang: "en" | "ms"; children: React.ReactNode }>) {
  return (
    // The pre-paint script sets the theme on <html> before React hydrates;
    // suppressHydrationWarning accepts that.
    <html lang={lang} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: PRE_PAINT_SCRIPT }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
