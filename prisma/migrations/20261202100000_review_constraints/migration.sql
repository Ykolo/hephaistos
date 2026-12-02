-- Avis clients (HEP-90) : migration additive, écrite à la main.
--
-- 1. Un avis par produit et par acheteur. L'email est stocké en minuscules
--    par l'application : l'index simple suffit.
-- 2. Clés étrangères vers le produit et la commande, absentes depuis `init`.
--
-- Aucun avis n'a pu être déposé avant ce lot : en production la table est
-- vide. Une base de développement qui contiendrait des avis de test orphelins
-- (produit de test supprimé) doit être nettoyée à la main avant d'appliquer.

CREATE UNIQUE INDEX "Review_productId_email_key" ON "Review"("productId", "email");

ALTER TABLE "Review" ADD CONSTRAINT "Review_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Review" ADD CONSTRAINT "Review_orderId_fkey"
  FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE;
