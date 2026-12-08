-- 143 · Lot 17-A : une réception n'entre qu'une fois.
--
-- 1. Clé de saisie : le formulaire de réception crée une clé à son ouverture
--    et la garde après une erreur réseau. Même clé et même contenu : la
--    réception existante est rendue (rien n'entre deux fois) ; même clé,
--    autre contenu : 409. Mécanisme du lot 07-A (ventes) et 09-A (dépenses).
-- 2. Une réception appartient à une commande qui existe : clé étrangère
--    receptions.commande_id → commandes_fournisseur, ON DELETE RESTRICT
--    (une commande reçue ne se supprime plus ; le lot 16-B ne supprime déjà
--    que les brouillons). Les réceptions orphelines déjà en base (commande
--    supprimée avant ce lot) ne sont jamais supprimées : elles sont listées en
--    NOTICE et la contrainte est alors posée sans être validée (elle vaut
--    pour toute nouvelle ligne) ; sans orpheline, elle est validée.
-- Base neuve : colonnes, index et contrainte aussi dans ci-baseline.sql.

ALTER TABLE receptions
  ADD COLUMN IF NOT EXISTS cle_saisie varchar(80),
  ADD COLUMN IF NOT EXISTS empreinte_saisie varchar(64);

CREATE UNIQUE INDEX IF NOT EXISTS uq_receptions_cle_saisie ON receptions (cle_saisie) WHERE cle_saisie IS NOT NULL;

DO $$
DECLARE
  v_orphelines text;
BEGIN
  SELECT string_agg(r.numero_reception || ' (commande n° ' || r.commande_id || ')', ', ' ORDER BY r.id)
    INTO v_orphelines
    FROM receptions r
   WHERE NOT EXISTS (SELECT 1 FROM commandes_fournisseur c WHERE c.id = r.commande_id);

  ALTER TABLE receptions DROP CONSTRAINT IF EXISTS receptions_commande_id_fkey;
  ALTER TABLE receptions
    ADD CONSTRAINT receptions_commande_id_fkey FOREIGN KEY (commande_id)
    REFERENCES commandes_fournisseur(id) ON DELETE RESTRICT NOT VALID;

  IF v_orphelines IS NULL THEN
    ALTER TABLE receptions VALIDATE CONSTRAINT receptions_commande_id_fkey;
  ELSE
    RAISE NOTICE '143 : réceptions sans commande (commande supprimée avant le lot 17-A), gardées telles quelles — à rattacher à la main : %', v_orphelines;
  END IF;
END $$;
