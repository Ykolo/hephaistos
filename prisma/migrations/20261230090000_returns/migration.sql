-- Retours (HEP-73). Additive : le code précédent ignore ces colonnes.

-- CreateEnum
CREATE TYPE "ReturnKind" AS ENUM ('WITHDRAWAL', 'DEFECT', 'OTHER');

-- AlterTable
ALTER TABLE "ReturnRequest" ADD COLUMN     "actorId" TEXT,
ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "decisionNote" TEXT,
ADD COLUMN     "kind" "ReturnKind" NOT NULL DEFAULT 'OTHER',
ADD COLUMN     "labelError" TEXT,
ADD COLUMN     "labelReference" TEXT,
ADD COLUMN     "labelRequestedAt" TIMESTAMP(3),
ADD COLUMN     "lines" JSONB,
ADD COLUMN     "parcelExpected" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "receivedAt" TIMESTAMP(3),
ADD COLUMN     "refundId" TEXT,
ADD COLUMN     "refundedAt" TIMESTAMP(3),
ADD COLUMN     "rejectedAt" TIMESTAMP(3),
ADD COLUMN     "restocked" JSONB,
ADD COLUMN     "sendcloudParcelId" TEXT,
ADD COLUMN     "sendcloudReturnId" TEXT,
ADD COLUMN     "trackingNumber" TEXT,
ADD COLUMN     "trackingUrl" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateIndex
CREATE UNIQUE INDEX "ReturnRequest_refundId_key" ON "ReturnRequest"("refundId");

-- CreateIndex
CREATE UNIQUE INDEX "ReturnRequest_labelReference_key" ON "ReturnRequest"("labelReference");

-- CreateIndex
CREATE UNIQUE INDEX "ReturnRequest_sendcloudReturnId_key" ON "ReturnRequest"("sendcloudReturnId");

-- CreateIndex
CREATE UNIQUE INDEX "ReturnRequest_sendcloudParcelId_key" ON "ReturnRequest"("sendcloudParcelId");

-- CreateIndex
CREATE INDEX "ReturnRequest_status_createdAt_idx" ON "ReturnRequest"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE SET NULL ON UPDATE CASCADE;

