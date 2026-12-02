// The caller's address as the platform reports it. On Vercel, x-real-ip and
// x-forwarded-for are set by the platform, not the client. Locally they are
// usually absent, so every caller shares "unknown".
export function clientAddress(request: Request) {
  const forwarded =
    request.headers.get("x-real-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0] ??
    "";
  return forwarded.trim().slice(0, 64) || "unknown";
}
