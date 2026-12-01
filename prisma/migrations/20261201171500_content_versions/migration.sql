-- HEP-81 : textes éditables versionnés et CGV figées sur la commande.
-- Migration additive, écrite à la main : rien n'est supprimé ni réécrit.

-- AlterTable
ALTER TABLE "ContentBlock" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "ContentBlockVersion" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "title" TEXT,
    "bodyMd" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT,

    CONSTRAINT "ContentBlockVersion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ContentBlockVersion_key_version_key" ON "ContentBlockVersion"("key", "version");

-- AddForeignKey
ALTER TABLE "ContentBlockVersion" ADD CONSTRAINT "ContentBlockVersion_key_fkey" FOREIGN KEY ("key") REFERENCES "ContentBlock"("key") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Un texte déjà en base devient sa propre version 1 : l'historique commence
-- avec ce qui était affiché.
INSERT INTO "ContentBlockVersion" ("id", "key", "version", "title", "bodyMd", "createdAt", "createdBy")
SELECT gen_random_uuid()::text, "key", 1, "title", "bodyMd", "updatedAt", "updatedBy" FROM "ContentBlock";

-- AlterTable
ALTER TABLE "Order" ADD COLUMN "cgvVersion" INTEGER;
