-- 146 · Lot 08-K : corriger une journée de caisse sans rien effacer.
--
-- Un paiement saisi en espèces alors qu'il était réglé par Wave (ou
-- l'inverse) se corrige d'un geste du gérant :
--   - caisse encore ouverte : son mouvement est contre-passé et un nouveau est
--     écrit avec le bon mode (deux mouvements liés, comme toute annulation) ;
--   - journée déjà clôturée : jamais de réouverture. Deux mouvements de
--     catégorie `correction` sont écrits dans la session ouverte de la
--     boutique, liés au mouvement d'origine (`reverses_mouvement_id`) ; ils ne
--     comptent ni dans les espèces attendues ni dans les totaux par mode de la
--     session du jour (l'argent appartient à la journée close), et la session
--     close garde son écart d'origine, avec l'écart corrigé à côté
--     (`ecart_corrige`).
-- Base neuve : contrainte et colonne aussi dans ci-baseline.sql.

ALTER TABLE mouvements_caisse DROP CONSTRAINT IF EXISTS mouvements_caisse_categorie_check;
ALTER TABLE mouvements_caisse ADD CONSTRAINT mouvements_caisse_categorie_check CHECK (
  ((categorie)::text = ANY (ARRAY[('paiement_client'::character varying)::text, ('acompte_client'::character varying)::text, ('apport'::character varying)::text, ('autre_entree'::character varying)::text, ('depense'::character varying)::text, ('paiement_fournisseur'::character varying)::text, ('retrait_banque'::character varying)::text, ('remboursement_client'::character varying)::text, ('autre_sortie'::character varying)::text, ('correction'::character varying)::text]))
);

ALTER TABLE sessions_caisse ADD COLUMN IF NOT EXISTS ecart_corrige numeric(15,2);
