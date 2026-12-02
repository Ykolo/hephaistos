-- Registre des demandes RGPD (HEP-68). Migration additive, écrite à la main :
-- une table et deux types neufs, rien de modifié dans l'existant.

CREATE TYPE "DataRequestKind" AS ENUM ('EXPORT', 'ERASURE');

CREATE TYPE "DataRequestStatus" AS ENUM ('COMPLETED', 'REFUSED');

CREATE TABLE "DataRequest" (
    "id" TEXT NOT NULL,
    "kind" "DataRequestKind" NOT NULL,
    "status" "DataRequestStatus" NOT NULL,
    "channel" TEXT NOT NULL,
    "subjectHash" TEXT NOT NULL,
    "userId" TEXT,
    "actorId" TEXT,
    "summary" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "DataRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "DataRequest_subjectHash_idx" ON "DataRequest"("subjectHash");

CREATE INDEX "DataRequest_createdAt_idx" ON "DataRequest"("createdAt");
