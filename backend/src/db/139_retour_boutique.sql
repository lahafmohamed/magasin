-- Lot 05-C/1 : l'article rendu rentre dans la boutique où le client le rapporte,
-- et l'argent sort du tiroir de cette boutique.
--
-- Avant : l'approbation d'un retour remettait l'article à l'emplacement de la
-- facture (sinon à l'emplacement principal), et l'avoir du retour prenait la
-- boutique de la facture — un article vendu à MAG-2 et rapporté à MAG-1
-- rentrait à MAG-2, et les espèces sortaient du tiroir de MAG-2 (fiche 05, B5).
--
--   retours.location_id       la boutique où le client rapporte l'article,
--                             choisie à la création (NULL : retour d'avant le
--                             lot, encore traité comme avant — la boutique de
--                             la facture).
--   retour_lignes.location_id l'emplacement où la ligne est rentrée, écrit à
--                             l'approbation ; l'annulation d'un retour approuvé
--                             reprend l'article là, et nulle part ailleurs.
--
-- `create_avoir_from_retour()` donne à l'avoir la boutique du retour : son
-- remboursement en espèces sort de ce tiroir.

ALTER TABLE public.retours ADD COLUMN IF NOT EXISTS location_id integer;
ALTER TABLE public.retour_lignes ADD COLUMN IF NOT EXISTS location_id integer;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'retours_location_id_fkey') THEN
    ALTER TABLE public.retours
      ADD CONSTRAINT retours_location_id_fkey FOREIGN KEY (location_id)
      REFERENCES public.stock_locations(id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'retour_lignes_location_id_fkey') THEN
    ALTER TABLE public.retour_lignes
      ADD CONSTRAINT retour_lignes_location_id_fkey FOREIGN KEY (location_id)
      REFERENCES public.stock_locations(id) ON DELETE RESTRICT;
  END IF;
END $$;

-- Rattrapage : un retour approuvé a déjà remis ses lignes en stock ; on écrit
-- où, d'après son mouvement « retour » (sinon la règle d'avant : l'emplacement
-- de la facture, puis l'emplacement principal actif). Un retour en attente
-- prend la boutique de sa facture, celle que l'ancienne règle lui aurait donnée.
DO $$
DECLARE
  v_lignes     integer;
  v_sans_mvt   integer;
  v_retours    integer;
BEGIN
  WITH principal AS (
    SELECT id FROM public.stock_locations WHERE est_principal AND actif ORDER BY id LIMIT 1
  ), source AS (
    SELECT rl.id,
           (SELECT m.location_id
              FROM public.mouvements_stock m
             WHERE m.type_mouvement = 'retour'
               AND m.reference_liee = r.numero_retour
               AND m.produit_id = rl.produit_id
               AND m.location_id IS NOT NULL
             ORDER BY m.id
             LIMIT 1) AS lieu_mouvement,
           COALESCE(f.location_id, (SELECT id FROM principal)) AS lieu_regle
      FROM public.retour_lignes rl
      JOIN public.retours r ON r.id = rl.retour_id
      LEFT JOIN public.factures f ON f.id = rl.facture_id
     WHERE r.statut = 'traite' AND rl.location_id IS NULL
  )
  UPDATE public.retour_lignes rl
     SET location_id = COALESCE(s.lieu_mouvement, s.lieu_regle)
    FROM source s
   WHERE s.id = rl.id;
  GET DIAGNOSTICS v_lignes = ROW_COUNT;

  SELECT count(*) INTO v_sans_mvt
    FROM public.retour_lignes rl
    JOIN public.retours r ON r.id = rl.retour_id
   WHERE r.statut = 'traite'
     AND NOT EXISTS (SELECT 1 FROM public.mouvements_stock m
                      WHERE m.type_mouvement = 'retour' AND m.reference_liee = r.numero_retour
                        AND m.produit_id = rl.produit_id);

  UPDATE public.retours r
     SET location_id = COALESCE(
           (SELECT MIN(rl.location_id) FROM public.retour_lignes rl WHERE rl.retour_id = r.id),
           (SELECT f.location_id FROM public.retour_lignes rl JOIN public.factures f ON f.id = rl.facture_id
             WHERE rl.retour_id = r.id ORDER BY rl.id LIMIT 1),
           (SELECT id FROM public.stock_locations WHERE est_principal AND actif ORDER BY id LIMIT 1))
   WHERE r.location_id IS NULL AND r.statut IN ('traite', 'en_attente');
  GET DIAGNOSTICS v_retours = ROW_COUNT;

  RAISE NOTICE 'Lot 05-C/1 : % ligne(s) de retour approuvé situées, dont % sans mouvement « retour » retrouvé (emplacement de la facture) ; % retour(s) rattaché(s) à une boutique.',
    v_lignes, v_sans_mvt, v_retours;
END $$;

CREATE OR REPLACE FUNCTION public.create_avoir_from_retour(p_retour_id integer, p_user_id integer) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_retour      RECORD;
  v_avoir_id    INTEGER;
  v_numero      VARCHAR(50);
  v_existant    VARCHAR(50);
  v_total       NUMERIC(15, 2);
  v_nb_factures INTEGER;
  v_facture_id  INTEGER;
  v_location_id INTEGER;
BEGIN
  SELECT * INTO v_retour FROM retours WHERE id = p_retour_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Retour introuvable.' USING ERRCODE = 'HK404';
  END IF;

  IF v_retour.statut IS DISTINCT FROM 'traite' THEN
    RAISE EXCEPTION 'Approuvez le retour % avant de créer son avoir.', v_retour.numero_retour
      USING ERRCODE = 'HK409';
  END IF;

  SELECT numero_avoir INTO v_existant
    FROM factures_avoir
   WHERE retour_id = p_retour_id
     AND deleted_at IS NULL
     AND statut IS DISTINCT FROM 'annule'
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Le retour % a déjà son avoir : %.', v_retour.numero_retour, v_existant
      USING ERRCODE = 'HK409';
  END IF;

  SELECT COALESCE(SUM(total_ligne), 0), COUNT(DISTINCT facture_id), MIN(facture_id)
    INTO v_total, v_nb_factures, v_facture_id
    FROM retour_lignes
   WHERE retour_id = p_retour_id;

  IF v_total <= 0 THEN
    RAISE EXCEPTION 'Le retour % n’a aucun montant à rembourser.', v_retour.numero_retour
      USING ERRCODE = 'HK422';
  END IF;

  -- Facture d'origine : seulement quand le retour n'en concerne qu'une.
  IF v_nb_factures <> 1 THEN
    v_facture_id := NULL;
  ELSE
    SELECT location_id INTO v_location_id FROM factures WHERE id = v_facture_id;
  END IF;
  -- Lot 05-C/1 : la boutique du retour (là où le client a rapporté l'article)
  -- passe avant celle de la facture : le remboursement sort de son tiroir.
  v_location_id := COALESCE(v_retour.location_id, v_location_id);

  -- Même séquence et même format que NumberingService ('avoir').
  v_numero := 'AVOIR-' || EXTRACT(YEAR FROM CURRENT_DATE)::int || '-'
              || LPAD(nextval('avoir_seq')::text, 5, '0');

  INSERT INTO factures_avoir (
    numero_avoir, tiers_id, facture_origine_id, retour_id, date_avoir,
    sous_total, tva, total, total_ht, total_ttc,
    statut, avoir_type, notes, location_id, cree_par
  ) VALUES (
    v_numero, v_retour.tiers_id, v_facture_id, p_retour_id, CURRENT_DATE,
    v_total, 0, v_total, v_total, v_total,          -- pas de TVA (027)
    'valide', 'retour', 'Avoir du retour ' || v_retour.numero_retour, v_location_id, p_user_id
  ) RETURNING id INTO v_avoir_id;

  -- Lot 05-A/2 : chaque ligne d'avoir garde la ligne vendue qu'elle crédite.
  INSERT INTO document_lignes (document_type, document_id, produit_id, description, quantite, prix_unitaire, total_ligne, parent_ligne_id)
  SELECT 'avoir', v_avoir_id, rl.produit_id, p.nom, rl.quantite, rl.prix_unitaire, rl.total_ligne, rl.document_ligne_id
    FROM retour_lignes rl
    LEFT JOIN produits p ON p.id = rl.produit_id
   WHERE rl.retour_id = p_retour_id
   ORDER BY rl.id;

  INSERT INTO compte_client_lignes (
    tiers_id, type_operation, document_id, document_numero,
    montant_debit, montant_credit, notes, cree_par
  ) VALUES (
    v_retour.tiers_id, 'avoir', v_avoir_id, v_numero,
    0, v_total, 'Avoir ' || v_numero || ' du retour ' || v_retour.numero_retour, p_user_id
  );

  RETURN v_avoir_id;
END;
$$;
