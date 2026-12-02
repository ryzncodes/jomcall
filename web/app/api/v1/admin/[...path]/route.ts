import { dispatchAdmin } from "@/lib/server/admin-api";
// The hosted admin's API; the rest of /api/v1 is the workspace API.
export const dynamic = "force-dynamic";
export const GET = dispatchAdmin;
export const POST = dispatchAdmin;
