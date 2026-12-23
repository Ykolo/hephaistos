-- Expéditions Sendcloud (HEP-69). Additive : le code précédent n'écrit jamais
-- dans "Shipment", et les colonnes nouvelles sont facultatives ou par défaut.

-- CreateEnum
CREATE TYPE "ShipmentState" AS ENUM ('DRAFT', 'PENDING', 'ANNOUNCED', 'FAILED', 'CANCELING', 'CANCELED');

-- AlterTable
ALTER TABLE "Shipment" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "lastError" TEXT,
ADD COLUMN     "sendcloudReference" TEXT,
ADD COLUMN     "sendcloudShipmentId" TEXT,
ADD COLUMN     "state" "ShipmentState" NOT NULL DEFAULT 'ANNOUNCED',
ADD COLUMN     "statusAt" TIMESTAMP(3),
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "weightGrams" INTEGER;

-- CreateIndex
CREATE UNIQUE INDEX "Shipment_sendcloudReference_key" ON "Shipment"("sendcloudReference");

-- CreateIndex
CREATE UNIQUE INDEX "Shipment_sendcloudShipmentId_key" ON "Shipment"("sendcloudShipmentId");

-- CreateIndex
CREATE UNIQUE INDEX "Shipment_sendcloudParcelId_key" ON "Shipment"("sendcloudParcelId");

-- CreateIndex
CREATE INDEX "Shipment_state_updatedAt_idx" ON "Shipment"("state", "updatedAt");
