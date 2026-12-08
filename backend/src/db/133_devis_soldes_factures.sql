-- 133_devis_soldes_factures.sql — lot 01-A : un devis soldé est « Facturé ».
--
-- Depuis le lot 01-A, la facture qui solde un devis le passe à « Facturé »
-- (`converti`, `synchroniserStatutDevis` dans LivraisonDevis.ts) : chaque
-- ligne livrée et facturée (`devis_livraison()` sur les bons facturés) et
-- aucun bon qui attend encore (à livrer, ou livré sans facture). Avant le
-- lot, rien ne posait ce statut sur ce chemin : un devis livré puis facturé
-- restait « Confirmé », et plus rien ne pouvait l'en sortir (« Facturé » ne se
-- choisit pas à la main). Même règle, une fois, sur les devis existants.
--
-- Données seulement, aucun changement de schéma. Rejouable : ne touche que
-- les devis « Confirmé » qui remplissent la règle. Un devis encore à livrer,
-- ou livré sans facture, reste « Confirmé ». Les devis passés sont listés en
-- NOTICE ; `scripts/verifier-base.mjs` liste ceux qui resteraient.

DO $$
DECLARE
  n integer;
  numeros text;
BEGIN
  WITH soldes AS (
    UPDATE devis d
       SET statut = 'converti', updated_at = CURRENT_TIMESTAMP
     WHERE d.deleted_at IS NULL
       AND d.statut = 'accepte'
       AND EXISTS (SELECT 1 FROM devis_livraison(d.id) x)
       AND NOT EXISTS (SELECT 1 FROM devis_livraison(d.id, NULL, ARRAY['facture']) x
                        WHERE x.livre < x.quantite)
       AND NOT EXISTS (SELECT 1 FROM bons_livraison b
                        WHERE b.devis_id = d.id AND b.deleted_at IS NULL
                          AND b.statut IN ('brouillon', 'valide', 'livre')
                          AND b.facture_id IS NULL)
    RETURNING d.numero_devis
  )
  SELECT count(*), string_agg(numero_devis, ', ' ORDER BY numero_devis)
    INTO n, numeros
    FROM soldes;

  IF n > 0 THEN
    RAISE NOTICE '133 : % devis tout livré(s) et tout facturé(s) passent de « Confirmé » à « Facturé » : %', n, numeros;
  END IF;
END $$;
