-- HEP-77 : panier abandonné signalé à Brevo une seule fois.
-- Additive et nullable : compatible avec le code précédent (RUNBOOK-deploiement).
ALTER TABLE "Cart" ADD COLUMN "abandonedEventAt" TIMESTAMP(3);

-- Rattrapage des contacts à synchroniser (cron quotidien).
CREATE INDEX "Subscriber_brevoSyncedAt_idx" ON "Subscriber"("brevoSyncedAt");
