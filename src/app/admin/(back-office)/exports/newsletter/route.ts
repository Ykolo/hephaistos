import { adminExportResponse } from "@/server/admin-export";

/** Export CSV « newsletter » (HEP-82). Garde, journal et flux : `adminExportResponse`. */
export function GET(request: Request) {
  return adminExportResponse(request, "newsletter");
}
