import { adminExportResponse } from "@/server/admin-export";

/** Export CSV « ventes » (HEP-82). Garde, journal et flux : `adminExportResponse`. */
export function GET(request: Request) {
  return adminExportResponse(request, "ventes");
}
