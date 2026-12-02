import { NotFoundBody } from "@/components/not-found-body";
// This root layout's own 404, for its pages that call notFound().
export default function NotFound() {
  return <NotFoundBody />;
}
