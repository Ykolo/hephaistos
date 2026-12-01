import { adminExportResponse } from "@/server/admin-export";

/** Export CSV « clients » (HEP-82). Garde, journal et flux : `adminExportResponse`. */
export function GET(request: Request) {
  return adminExportResponse(request, "clients");
}
