-- 130 · Lot 03-B : une facture se compte en francs entiers.
--
-- Le FCFA n'a pas de centimes. Une remise de 33,3 % sur 3 × 3 500 donnait
-- 22 503,50 F : l'écran affichait 22 504, refusait d'encaisser 22 504 (« dépasse
-- le reste dû »), et 7 003 payés sur 7 003,50 laissaient « 1 F » dû à vie.
--
-- 1. Factures déjà ouvertes : celles dont le reste dû a des centimes sont
--    arrondies au franc inférieur, en faveur du client. Le total perd ses
--    centimes, portés en remise globale (sous-total − remise = total reste
--    vrai) ; reste dû et statut suivent (« partielle » à 0,50 F près devient
--    « payee »). Chaque facture arrondie laisse :
--      - une ligne au journal d'audit (source « systeme ») : avant, après, motif ;
--      - une ligne « ajustement » au compte client ;
--      - un solde client baissé des mêmes centimes.
--    Une facture dont le reste ne tombe pas juste même après l'arrondi (payée
--    avec des centimes) n'est pas devinée : elle est listée (NOTICE) et laissée
--    telle quelle. Aucune écriture comptable : la comptabilité est cachée au
--    commerçant et sera recalculée depuis les pièces (lot 22-C).
-- 2. Deux triggers refusent ensuite tout montant en centimes sur le total d'une
--    facture (ce que le client doit) et sur le total de ses lignes : à
--    l'insertion, et à la modification quand la valeur change. Le sous-total
--    et la remise globale ne sont pas contrôlés : l'application les tient
--    (sous-total = somme des lignes, remise globale portée par les lignes), et
--    une facture arrondie à l'étape 1 garde ses centimes de remise. Le refus
--    est en français, SQLSTATE HK422 (l'API répond 422).
--
-- Rejouable : une seconde passe ne trouve plus rien à arrondir, et l'étape 1
-- passe même si les triggers existent déjà (elle n'écrit qu'un total entier).

DO $$
DECLARE
  r RECORD;
  v_centimes numeric(15,2);
  v_total numeric(15,2);
  v_reste numeric(15,2);
  v_statut varchar(20);
  v_arrondies integer := 0;
  v_laissees integer := 0;
BEGIN
  FOR r IN
    SELECT f.id, f.numero_facture, f.tiers_id, f.total, COALESCE(f.montant_paye, 0) AS paye,
           COALESCE(f.remise_globale, 0) AS remise_globale, f.statut, f.location_id
      FROM factures f
     WHERE f.deleted_at IS NULL
       AND f.statut IN ('en_attente', 'partielle')
       AND f.total - COALESCE(f.montant_paye, 0) > 0
       AND f.total - COALESCE(f.montant_paye, 0) <> trunc(f.total - COALESCE(f.montant_paye, 0))
     ORDER BY f.id
       FOR UPDATE
  LOOP
    v_centimes := (r.total - r.paye) - trunc(r.total - r.paye);
    v_total := r.total - v_centimes;
    IF v_total <> trunc(v_total) THEN
      RAISE NOTICE '130 : % laissée telle quelle (total %, payé %) : le reste dû ne tombe pas sur un franc entier.',
        r.numero_facture, r.total, r.paye;
      v_laissees := v_laissees + 1;
      CONTINUE;
    END IF;

    v_reste := GREATEST(v_total - r.paye, 0);
    v_statut := CASE WHEN r.paye >= v_total THEN 'payee'
                     WHEN r.paye > 0 THEN 'partielle'
                     ELSE 'en_attente' END;

    UPDATE factures
       SET total = v_total,
           remise_globale = r.remise_globale + v_centimes,
           remaining_due = v_reste,
           statut = v_statut
     WHERE id = r.id;

    INSERT INTO compte_client_lignes
      (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes)
    VALUES
      (r.tiers_id, 'ajustement', r.id, r.numero_facture, 0, v_centimes,
       'Arrondi au franc de ' || r.numero_facture || ' : le FCFA n''a pas de centimes (lot 03-B)');

    UPDATE tiers
       SET solde_client_actuel = COALESCE(solde_client_actuel, 0) - v_centimes
     WHERE id = r.tiers_id;

    INSERT INTO audit_log
      (user_id, action, table_name, record_id, old_values, new_values,
       document_numero, montant, motif, magasin_id, source)
    VALUES
      (NULL, 'update', 'factures', r.id,
       jsonb_build_object('total', r.total, 'remise_globale', r.remise_globale,
                          'reste_du', r.total - r.paye, 'statut', r.statut),
       jsonb_build_object('total', v_total, 'remise_globale', r.remise_globale + v_centimes,
                          'reste_du', v_reste, 'statut', v_statut),
       r.numero_facture, v_centimes,
       'Arrondi au franc : le FCFA n''a pas de centimes (lot 03-B)',
       (SELECT m.id FROM magasins m WHERE m.location_id = r.location_id ORDER BY m.id LIMIT 1),
       'systeme');

    v_arrondies := v_arrondies + 1;
  END LOOP;

  RAISE NOTICE '130 : % facture(s) arrondie(s) au franc, % laissée(s) telle(s) quelle(s).', v_arrondies, v_laissees;
END $$;


-- Une facture : le total (ce que le client doit) en francs entiers.
CREATE OR REPLACE FUNCTION public.facture_francs_entiers() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.total IS NOT DISTINCT FROM OLD.total THEN
    RETURN NEW;
  END IF;
  IF NEW.total <> trunc(NEW.total) THEN
    RAISE EXCEPTION 'Facture % : montant en centimes refusé (total %). Une facture se compte en francs entiers.',
      COALESCE(NEW.numero_facture, 'nouvelle'), NEW.total
      USING ERRCODE = 'HK422';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_facture_francs_entiers ON public.factures;
CREATE TRIGGER trg_facture_francs_entiers
  BEFORE INSERT OR UPDATE OF total ON public.factures
  FOR EACH ROW EXECUTE FUNCTION public.facture_francs_entiers();


-- Une ligne de facture : total de ligne en francs entiers (devis, bons et
-- avoirs sont arrondis par l'application, sans contrôle en base).
CREATE OR REPLACE FUNCTION public.ligne_facture_francs_entiers() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.total_ligne IS NOT DISTINCT FROM OLD.total_ligne THEN
    RETURN NEW;
  END IF;
  IF NEW.total_ligne <> trunc(NEW.total_ligne) THEN
    RAISE EXCEPTION 'Ligne de facture : montant en centimes refusé (%). Une facture se compte en francs entiers.',
      NEW.total_ligne
      USING ERRCODE = 'HK422';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_ligne_facture_francs_entiers ON public.document_lignes;
CREATE TRIGGER trg_ligne_facture_francs_entiers
  BEFORE INSERT OR UPDATE OF total_ligne ON public.document_lignes
  FOR EACH ROW WHEN (NEW.document_type = 'facture')
  EXECUTE FUNCTION public.ligne_facture_francs_entiers();
