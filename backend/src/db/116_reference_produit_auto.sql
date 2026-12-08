-- 116 — Référence produit facultative (lot 10-E).
--
-- Un produit se crée avec un nom et un prix : laissée vide, sa référence est
-- donnée par NumberingService.nextProduitReference (« P-00001 »…), qui saute
-- toute référence déjà prise. Base neuve : séquence aussi dans ci-baseline.sql.

CREATE SEQUENCE IF NOT EXISTS produit_reference_seq;
