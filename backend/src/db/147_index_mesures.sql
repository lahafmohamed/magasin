-- 147 · Index mesurés (travail de nuit W3, 2026-12-11).
--
-- Chaque index ci-dessous a été admis sur mesure, pas sur intuition : banc
-- `nuit_3_test` (démo + 365 jours d'activité, multipliés : 48 150 factures,
-- 156 933 lignes de pièces, 104 430 mouvements de stock, 16 050 bons, 2 400
-- retours et avoirs, 5 020 contacts, 200 000 lignes de journal), requêtes
-- copiées des services, `EXPLAIN (ANALYZE, BUFFERS)` médiane de 5 passes
-- (`node scripts/mesure-index.mjs`). Règle d'admission : gain ≥ ×2 ou
-- disparition d'un parcours séquentiel d'une grande table.
-- Écartés après mesure : trigrammes sur `tiers` (gain sur une recherche rare,
-- perte sur une recherche fréquente « kou » : 13 → 30 ms), `paiements.mouvement_caisse_id`,
-- `mouvements_stock.transfer_id`, `factures_fournisseur.reception_id`,
-- `document_lignes.parent_ligne_id` (aucune requête ne filtre dessus).
--
-- Pas de CONCURRENTLY : migrate.mjs joue chaque migration dans une
-- transaction. Les tables visées restent petites chez un client (quelques
-- dizaines de milliers de lignes) : la construction prend moins d'une seconde.
-- Base neuve : même bloc en fin de ci-baseline.sql.

-- Lignes d'une facture fournisseur (FactureFournisseurService.getById) :
-- parcours séquentiel de toutes les lignes à chaque ouverture de la fiche.
CREATE INDEX IF NOT EXISTS idx_ff_lignes_facture
  ON public.facture_fournisseur_lignes (facture_id);

-- Bons d'un devis : devis_livraison() (livré cumulé, chaque bon créé ou livré),
-- DevisService.bonVivant, conversion BL → facture.
CREATE INDEX IF NOT EXISTS idx_bl_devis
  ON public.bons_livraison (devis_id) WHERE devis_id IS NOT NULL;

-- Bon d'une facture (lien historique bons_livraison.facture_id) : fil de vie
-- de la fiche facture (FactureService.getById), encours de crédit.
CREATE INDEX IF NOT EXISTS idx_bl_facture
  ON public.bons_livraison (facture_id) WHERE facture_id IS NOT NULL;

-- Devis d'une facture (lien historique devis.facture_id) : même fil de vie.
CREATE INDEX IF NOT EXISTS idx_devis_facture
  ON public.devis (facture_id) WHERE facture_id IS NOT NULL;

-- Avoir d'un retour : liste des retours (avoir actif de chaque ligne, une
-- boucle imbriquée sur toute la table des avoirs), création d'un avoir.
CREATE INDEX IF NOT EXISTS idx_avoir_retour
  ON public.factures_avoir (retour_id) WHERE retour_id IS NOT NULL;

-- Mouvements d'une pièce par son numéro : annulation d'une facture (stock
-- déjà rendu ?) — parcours de tout l'historique de stock sinon.
CREATE INDEX IF NOT EXISTS idx_mouvements_stock_reference
  ON public.mouvements_stock (reference_liee) WHERE reference_liee IS NOT NULL;

-- Jour d'une facture vivante : la vue ventes_nettes filtre `jour`
-- (= date_facture::date) dans tous les rapports, l'accueil et
-- ChiffresService ; l'index sur date_facture (horodatage) ne sert pas à ce
-- prédicat, d'où un parcours de toutes les factures pour un mois.
CREATE INDEX IF NOT EXISTS idx_factures_jour
  ON public.factures (((date_facture)::date)) WHERE deleted_at IS NULL;
