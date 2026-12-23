-- Vendeur figé sur la facture à son émission (HEP-61).
-- Nullable : les factures déjà émises lisent les réglages du jour.
ALTER TABLE "Invoice" ADD COLUMN "seller" JSONB;
