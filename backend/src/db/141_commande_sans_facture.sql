-- 141 · Lot 16-A : une commande n'est pas une dette.
--
-- Jusqu'ici, passer une commande fournisseur créait aussitôt une facture
-- fournisseur « en attente » du montant commandé (même numéro que la
-- commande), et le trigger d'achat passait l'écriture 601 / 401 le jour même,
-- rien reçu. Cette facture ne suivait ni la modification ni l'annulation de la
-- commande, et doublait la dette à l'arrivée de la vraie facture du
-- fournisseur. Le code ne la crée plus ; cette migration reprend celles qui
-- sont déjà en base (« factures automatiques » : rattachées à leur commande
-- et numérotées comme elle).
--
-- 1. Facture automatique sans paiement vivant : annulée (jamais supprimée),
--    et chacune de ses lignes d'écriture (pièce « facture_fournisseur ») a sa
--    contre-ligne, débit et crédit inversés, même compte (compte_id et
--    compte_numero tels que passés), datée du jour : la pièce s'annule à 0.
-- 2. Facture automatique réglée seulement par un acompte ou une compensation
--    (paiements « acompte_application ») : les applications sont retirées —
--    l'acompte redevient disponible —, leurs paiements sont marqués supprimés
--    (gardés pour l'historique), puis la facture est annulée et contre-passée
--    comme en 1. Les acomptes ainsi libérés (et les autres acomptes encore
--    disponibles de ces fournisseurs) sont réimputés aux factures saisies
--    encore dues du même fournisseur, plus anciennes d'abord — la règle de
--    SupplierAllocationService.allocateAvailableAdvances.
-- 3. Facture automatique payée au moins en partie avec de l'argent : laissée
--    telle quelle (l'argent est parti chez le fournisseur) et listée en
--    NOTICE — à lire à la mise à jour d'un client (deploy/README.md).
--
-- Chaque facture annulée laisse une ligne au journal d'audit (source
-- « systeme »). Données seulement : le schéma ne change pas. Rejouable : une
-- seconde passe ne trouve plus de facture automatique à annuler.

DO $$
DECLARE
  r RECORD;
  a RECORD;
  f RECORD;
  v_lignes integer;
  v_liberes numeric(15,2);
  v_reste numeric(15,2);
  v_montant numeric(15,2);
  v_paiement integer;
  v_annulees integer := 0;
  v_total_annule numeric(15,2) := 0;
  v_contre_lignes integer := 0;
  v_total_libere numeric(15,2) := 0;
  v_total_reimpute numeric(15,2) := 0;
  v_tiers integer[] := ARRAY[]::integer[];
  v_payees text;
  v_sans_commande text;
BEGIN
  FOR r IN
    SELECT ff.id, ff.tiers_id, ff.numero_facture_interne, ff.numero_facture_fournisseur,
           ff.total, ff.statut, COALESCE(ff.montant_paye, 0) AS montant_paye, c.numero_commande
      FROM factures_fournisseur ff
      JOIN commandes_fournisseur c
        ON c.id = ff.commande_id
       AND ff.numero_facture_fournisseur = c.numero_commande
     WHERE ff.statut <> 'annulee'
       AND NOT EXISTS (SELECT 1 FROM paiements_fournisseur pf
                        WHERE pf.facture_id = ff.id AND pf.deleted_at IS NULL
                          AND pf.source <> 'acompte_application')
     ORDER BY ff.id
       FOR UPDATE OF ff
  LOOP
    -- 2. Acomptes et compensations rendus disponibles.
    SELECT COALESCE(SUM(montant), 0) INTO v_liberes
      FROM acompte_applications_fournisseur WHERE facture_id = r.id;
    DELETE FROM acompte_applications_fournisseur WHERE facture_id = r.id;
    UPDATE paiements_fournisseur
       SET deleted_at = CURRENT_TIMESTAMP,
           notes = concat_ws(' — ', notes,
             'Retiré par la migration 141 : la facture automatique de la commande ' || r.numero_commande || ' est annulée (lot 16-A)')
     WHERE facture_id = r.id AND deleted_at IS NULL AND source = 'acompte_application';
    IF v_liberes > 0 THEN
      v_total_libere := v_total_libere + v_liberes;
      v_tiers := array_append(v_tiers, r.tiers_id);
    END IF;

    -- 1. Contre-passation de la pièce, ligne pour ligne.
    INSERT INTO ecritures_comptables
      (numero_piece, date_ecriture, journal, piece_id, piece_type, ligne_numero,
       compte_id, compte_numero, debit, credit, libelle, tiers_id, reference_type, reference_id)
    SELECT COALESCE(ec.numero_piece, r.numero_facture_interne), CURRENT_TIMESTAMP, ec.journal, ec.piece_id, ec.piece_type,
           m.max_ligne + ROW_NUMBER() OVER (ORDER BY ec.ligne_numero NULLS LAST, ec.id),
           ec.compte_id, ec.compte_numero, ec.credit, ec.debit,
           'Annulation de la facture automatique de la commande ' || r.numero_commande || ' (lot 16-A)',
           ec.tiers_id, ec.reference_type, ec.reference_id
      FROM ecritures_comptables ec
     CROSS JOIN (SELECT COALESCE(MAX(ligne_numero), 0) AS max_ligne
                   FROM ecritures_comptables
                  WHERE piece_type = 'facture_fournisseur' AND piece_id = r.id) m
     WHERE ec.piece_type = 'facture_fournisseur' AND ec.piece_id = r.id
       AND (ec.debit <> 0 OR ec.credit <> 0);
    GET DIAGNOSTICS v_lignes = ROW_COUNT;
    v_contre_lignes := v_contre_lignes + v_lignes;

    UPDATE factures_fournisseur
       SET statut = 'annulee',
           montant_paye = 0,
           reste_due = 0,
           notes = concat_ws(' — ', notes,
             'Annulée par la migration 141 : créée automatiquement à la commande ' || r.numero_commande
             || ', une commande n''est pas une dette (lot 16-A)')
     WHERE id = r.id;

    INSERT INTO audit_log
      (user_id, action, table_name, record_id, old_values, new_values,
       document_numero, montant, motif, source)
    VALUES
      (NULL, 'cancel', 'factures_fournisseur', r.id,
       jsonb_build_object('statut', r.statut, 'total', r.total, 'montant_paye', r.montant_paye,
                          'commande', r.numero_commande),
       jsonb_build_object('statut', 'annulee', 'ecritures_contre_passees', v_lignes,
                          'acomptes_liberes', v_liberes),
       r.numero_facture_interne, r.total,
       'Facture créée automatiquement à la commande ' || r.numero_commande
         || ' : une commande n''est pas une dette (lot 16-A)',
       'systeme');

    v_annulees := v_annulees + 1;
    v_total_annule := v_total_annule + r.total;
  END LOOP;

  -- 2 (suite). Réimputation des acomptes disponibles des fournisseurs touchés,
  -- plus anciens d'abord, aux factures saisies encore dues, plus anciennes
  -- d'abord (même règle que SupplierAllocationService).
  FOR a IN
    SELECT af.id, af.tiers_id, af.montant_restant, af.methode_paiement, af.date_acompte,
           af.magasin_id, af.cree_par
      FROM acomptes_fournisseur af
     WHERE af.tiers_id = ANY(v_tiers)
       AND af.statut IN ('disponible', 'partiellement_utilise')
       AND af.montant_restant > 0
       AND af.deleted_at IS NULL
     ORDER BY af.tiers_id, af.date_acompte, af.id
  LOOP
    -- Relu ici : une imputation précédente de ce fournisseur a pu l'entamer.
    SELECT montant_restant INTO v_reste FROM acomptes_fournisseur WHERE id = a.id;
    FOR f IN
      SELECT ff.id, GREATEST(ff.total - COALESCE(ff.montant_paye, 0), 0) AS restant
        FROM factures_fournisseur ff
       WHERE ff.tiers_id = a.tiers_id
         AND ff.statut <> 'annulee'
         AND GREATEST(ff.total - COALESCE(ff.montant_paye, 0), 0) > 0
       ORDER BY ff.date_facture, ff.id
    LOOP
      EXIT WHEN v_reste <= 0;
      v_montant := LEAST(v_reste, f.restant);
      INSERT INTO paiements_fournisseur
        (facture_id, montant, methode_paiement, date_paiement, reference, notes,
         magasin_id, source, idempotency_key, effectue_par)
      VALUES
        (f.id, v_montant, COALESCE(a.methode_paiement, 'virement'), a.date_acompte,
         'Acompte fournisseur n° ' || a.id,
         'Acompte fournisseur n° ' || a.id || ' réimputé après l''annulation des factures automatiques de commande (lot 16-A)',
         a.magasin_id, 'acompte_application', 'acof-141:' || a.id || ':' || f.id, a.cree_par)
      RETURNING id INTO v_paiement;
      INSERT INTO acompte_applications_fournisseur (acompte_id, facture_id, paiement_id, montant, cree_par, notes)
      VALUES (a.id, f.id, v_paiement, v_montant, a.cree_par,
              'Réimputé après l''annulation des factures automatiques de commande (lot 16-A)');
      v_reste := v_reste - v_montant;
      v_total_reimpute := v_total_reimpute + v_montant;
    END LOOP;
  END LOOP;

  RAISE NOTICE '141 : % facture(s) automatique(s) de commande annulée(s), % F en tout ; % ligne(s) d''écriture contre-passée(s) ; % F d''acomptes ou de compensations libérés, dont % F réimputés à des factures saisies.',
    v_annulees, v_total_annule, v_contre_lignes, v_total_libere, v_total_reimpute;

  -- 3. Factures automatiques payées avec de l'argent : laissées telles quelles.
  SELECT string_agg(ff.numero_facture_interne || ' (commande ' || c.numero_commande || ', total '
                    || ff.total || ' F, payé ' || COALESCE(ff.montant_paye, 0) || ' F)', ', ' ORDER BY ff.id)
    INTO v_payees
    FROM factures_fournisseur ff
    JOIN commandes_fournisseur c ON c.id = ff.commande_id AND ff.numero_facture_fournisseur = c.numero_commande
   WHERE ff.statut <> 'annulee';
  IF v_payees IS NOT NULL THEN
    RAISE NOTICE '141 : factures automatiques payées avec de l''argent, laissées telles quelles (à rapprocher de la vraie facture du fournisseur) : %', v_payees;
  END IF;

  -- Factures numérotées comme une commande mais détachées de toute commande :
  -- impossible de dire si elles sont automatiques, elles ne sont pas touchées.
  SELECT string_agg(ff.numero_facture_interne || ' (' || ff.numero_facture_fournisseur || ')', ', ' ORDER BY ff.id)
    INTO v_sans_commande
    FROM factures_fournisseur ff
   WHERE ff.commande_id IS NULL
     AND ff.numero_facture_fournisseur LIKE 'CMD-%'
     AND ff.statut <> 'annulee';
  IF v_sans_commande IS NOT NULL THEN
    RAISE NOTICE '141 : factures au numéro de commande sans commande rattachée, non touchées (à vérifier) : %', v_sans_commande;
  END IF;
END $$;
