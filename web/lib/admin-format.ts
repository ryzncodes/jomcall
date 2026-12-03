// Formatting for the hosted admin: ringgit from integer sen, Kuala Lumpur
// dates and times, minutes from seconds. Pure, for unit tests.

export function rm(sen: number): string {
  const sign = sen < 0 ? "−" : "";
  const abs = Math.abs(Math.trunc(sen));
  const whole = Math.floor(abs / 100).toLocaleString("en-MY");
  return `${sign}RM ${whole}.${String(abs % 100).padStart(2, "0")}`;
}

export function klDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kuala_Lumpur",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

export function klDate(iso: string | null | undefined): string {
  if (!iso) return "";
  // A bare date (YYYY-MM-DD) is already a Kuala Lumpur day.
  const d = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(iso + "T12:00:00+08:00") : new Date(iso);
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kuala_Lumpur",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(d);
}

export function minutes(seconds: number): string {
  if (!seconds) return "0";
  return (Math.round((seconds / 60) * 10) / 10).toLocaleString("en-MY");
}
