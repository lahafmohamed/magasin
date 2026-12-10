-- 144 · Lots 07-F et 08-D : tout l'argent passe par la caisse.
--
-- 1. Moov Money (`moov_money`) rejoint les modes de paiement, à côté de Wave,
--    Orange Money et MTN Money : chaque opérateur se rapproche de son propre
--    relevé le soir. L'ancien mode générique `mobile_money` reste accepté par
--    la base (anciennes lignes, toujours lisibles) ; l'API ne l'écrit plus.
-- 2. `mouvements_caisse.reference_externe` : la référence de la transaction
--    (numéro Wave, Orange, chèque…) recopiée de la pièce. La session montre
--    chaque mode avec sa référence, et l'aperçu de clôture compte les
--    paiements mobiles saisis sans référence.
-- 3. Le mouvement reste en ajout seul : sa référence ne change plus après
--    l'écriture, comme son montant et son mode.
-- Base neuve : contraintes, colonne et fonction aussi dans ci-baseline.sql.

ALTER TABLE paiements DROP CONSTRAINT IF EXISTS paiements_methode_paiement_check;
ALTER TABLE paiements ADD CONSTRAINT paiements_methode_paiement_check CHECK (
  ((methode_paiement)::text = ANY (ARRAY[('espece'::character varying)::text, ('carte'::character varying)::text, ('cheque'::character varying)::text, ('virement'::character varying)::text, ('mobile_money'::character varying)::text, ('orange_money'::character varying)::text, ('mtn_money'::character varying)::text, ('wave'::character varying)::text, ('moov_money'::character varying)::text, ('avoir'::character varying)::text]))
);

ALTER TABLE mouvements_caisse DROP CONSTRAINT IF EXISTS mouvements_caisse_methode_paiement_check;
ALTER TABLE mouvements_caisse ADD CONSTRAINT mouvements_caisse_methode_paiement_check CHECK (
  ((methode_paiement)::text = ANY (ARRAY[('espece'::character varying)::text, ('carte'::character varying)::text, ('cheque'::character varying)::text, ('virement'::character varying)::text, ('mobile_money'::character varying)::text, ('orange_money'::character varying)::text, ('mtn_money'::character varying)::text, ('wave'::character varying)::text, ('moov_money'::character varying)::text]))
);

ALTER TABLE depenses DROP CONSTRAINT IF EXISTS depenses_methode_paiement_check;
ALTER TABLE depenses ADD CONSTRAINT depenses_methode_paiement_check CHECK (
  ((methode_paiement)::text = ANY (ARRAY[('espece'::character varying)::text, ('carte'::character varying)::text, ('cheque'::character varying)::text, ('virement'::character varying)::text, ('mobile_money'::character varying)::text, ('orange_money'::character varying)::text, ('mtn_money'::character varying)::text, ('wave'::character varying)::text, ('moov_money'::character varying)::text]))
);

ALTER TABLE acomptes_clients DROP CONSTRAINT IF EXISTS acomptes_clients_methode_paiement_check;
ALTER TABLE acomptes_clients ADD CONSTRAINT acomptes_clients_methode_paiement_check CHECK (
  ((methode_paiement)::text = ANY (ARRAY[('espece'::character varying)::text, ('carte'::character varying)::text, ('cheque'::character varying)::text, ('virement'::character varying)::text, ('mobile_money'::character varying)::text, ('orange_money'::character varying)::text, ('mtn_money'::character varying)::text, ('wave'::character varying)::text, ('moov_money'::character varying)::text, ('compensation'::character varying)::text]))
);

ALTER TABLE acomptes_fournisseur DROP CONSTRAINT IF EXISTS acomptes_fournisseur_methode_paiement_check;
ALTER TABLE acomptes_fournisseur ADD CONSTRAINT acomptes_fournisseur_methode_paiement_check CHECK (
  ((methode_paiement)::text = ANY (ARRAY[('espece'::character varying)::text, ('carte'::character varying)::text, ('cheque'::character varying)::text, ('virement'::character varying)::text, ('mobile_money'::character varying)::text, ('orange_money'::character varying)::text, ('mtn_money'::character varying)::text, ('wave'::character varying)::text, ('moov_money'::character varying)::text, ('compensation'::character varying)::text]))
);

ALTER TABLE paiements_fournisseur DROP CONSTRAINT IF EXISTS paiements_fournisseur_methode_paiement_check;
ALTER TABLE paiements_fournisseur ADD CONSTRAINT paiements_fournisseur_methode_paiement_check CHECK (
  ((methode_paiement)::text = ANY (ARRAY[('espece'::character varying)::text, ('carte'::character varying)::text, ('cheque'::character varying)::text, ('virement'::character varying)::text, ('mobile_money'::character varying)::text, ('orange_money'::character varying)::text, ('mtn_money'::character varying)::text, ('wave'::character varying)::text, ('moov_money'::character varying)::text, ('compensation'::character varying)::text]))
);

ALTER TABLE mouvements_caisse ADD COLUMN IF NOT EXISTS reference_externe varchar(100);

-- Les mouvements déjà écrits prennent la référence de leur pièce (paiement de
-- facture, acompte client) : l'aperçu de clôture d'une session ouverte au
-- moment de la mise à jour ne compte pas « sans référence » un Wave qui en a
-- une. Avant le remplacement de la fonction ci-dessous, qui fige la colonne.
UPDATE mouvements_caisse m
   SET reference_externe = left(btrim(p.reference), 100)
  FROM paiements p
 WHERE m.reference_type = 'paiement' AND p.id = m.reference_id
   AND m.reference_externe IS NULL AND NULLIF(btrim(p.reference), '') IS NOT NULL;

UPDATE mouvements_caisse m
   SET reference_externe = left(btrim(a.reference_number), 100)
  FROM acomptes_clients a
 WHERE m.reference_type = 'acompte' AND a.id = m.reference_id
   AND m.reference_externe IS NULL AND NULLIF(btrim(a.reference_number), '') IS NOT NULL;

CREATE OR REPLACE FUNCTION public.enforce_mouvement_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_statut VARCHAR(20);
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Un mouvement de caisse ne se supprime pas (mouvement n° %) : enregistrez un mouvement inverse.', OLD.id;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Seuls le lien d'annulation (reversed_by_mouvement_id) et les dates de
    -- mise à jour peuvent changer ; jamais le montant, le mode, la référence
    -- ni l'origine.
    IF NEW.montant IS DISTINCT FROM OLD.montant
      OR NEW.type IS DISTINCT FROM OLD.type
      OR NEW.categorie IS DISTINCT FROM OLD.categorie
      OR NEW.reference_type IS DISTINCT FROM OLD.reference_type
      OR NEW.reference_id IS DISTINCT FROM OLD.reference_id
      OR NEW.methode_paiement IS DISTINCT FROM OLD.methode_paiement
      OR NEW.reference_externe IS DISTINCT FROM OLD.reference_externe
      OR NEW.session_caisse_id IS DISTINCT FROM OLD.session_caisse_id
    THEN
      RAISE EXCEPTION 'Le mouvement de caisse n° % ne peut plus être modifié : enregistrez un mouvement inverse.', OLD.id;
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT statut INTO v_statut FROM sessions_caisse WHERE id = NEW.session_caisse_id;
    IF v_statut IS NULL THEN
      RAISE EXCEPTION 'Session de caisse n° % introuvable.', NEW.session_caisse_id;
    END IF;
    IF v_statut <> 'ouverte' THEN
      RAISE EXCEPTION 'La session de caisse n° % est clôturée : impossible d’ajouter un mouvement.', NEW.session_caisse_id;
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;
