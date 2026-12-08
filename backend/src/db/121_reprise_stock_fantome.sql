-- Lot 10-A/1 — Reprise du stock fantôme.
--
-- Le stock d'un produit vivait à deux endroits : par emplacement
-- (`stock_par_location`) et en total (`produits.stock`). Un produit sans ligne
-- d'emplacement gardait son stock dans le total seul (« legacy »), et une vente
-- dans un emplacement sans ligne se déduisait du total seul. Ce stock n'était
-- nulle part : invisible au transfert, effacé à la réception suivante (le
-- trigger recalcule le total depuis les emplacements).
--
-- Ici, chaque écart `produits.stock − Σ(emplacements actifs)` est rangé dans
-- un emplacement, d'après les mouvements :
--   * stock à placer (écart > 0) : d'abord là où les mouvements disent qu'il
--     en reste plus que l'emplacement n'en porte (Σ mouvements − quantité), le
--     plus grand surplus d'abord ; le reste — stock initial saisi sans mouvement
--     (D9) — à l'emplacement principal, sauf la part que porte déjà un
--     emplacement inactif (exclu du total, il n'est pas à ranger deux fois) ;
--   * stock à retirer (écart < 0, vente déduite du total seul) : d'abord là où
--     l'emplacement porte plus que ses mouvements, puis au plus gros stock.
-- Chaque correction est un mouvement « ajustement » de référence
-- `REPRISE-10A` : la liste des produits repris est
--   SELECT * FROM mouvements_stock WHERE reference_liee = 'REPRISE-10A';
-- Les pièces déjà effacées par une réception ne reviennent pas : rien ne les
-- distingue d'une perte réelle. L'écart entre mouvements et stock les montre ;
-- un inventaire (fiche 12) tranche.
--
-- Contrôle final : 0 écart, sinon la migration échoue (rien n'est écrit).

DO $$
DECLARE
  v_principal integer;
  r record;
  l record;
  v_reste integer;
  v_prend integer;
  v_cout numeric;
  v_repris integer := 0;
  v_ecarts integer;
BEGIN
  SELECT id INTO v_principal
  FROM stock_locations
  WHERE actif
  ORDER BY est_principal DESC, id
  LIMIT 1;

  FOR r IN
    SELECT p.id, GREATEST(p.stock, 0) AS cible, COALESCE(p.prix_achat, 0) AS prix_achat,
           COALESCE((SELECT SUM(spl.quantite)
                     FROM stock_par_location spl
                     JOIN stock_locations sl ON sl.id = spl.location_id AND sl.actif
                     WHERE spl.produit_id = p.id), 0) AS somme
    FROM produits p
    ORDER BY p.id
  LOOP
    v_reste := r.cible - r.somme;
    CONTINUE WHEN v_reste = 0;
    IF v_principal IS NULL THEN
      RAISE EXCEPTION 'Reprise du stock (10-A) : aucun emplacement actif pour ranger le stock du produit %.', r.id;
    END IF;
    v_repris := v_repris + 1;

    IF v_reste > 0 THEN
      -- Emplacements où les mouvements laissent plus de stock que la ligne n'en porte.
      FOR l IN
        SELECT sl.id AS location_id,
               COALESCE(spl.quantite, 0) AS quantite,
               COALESCE(spl.cmp, 0) AS cmp,
               COALESCE(m.net, 0) - COALESCE(spl.quantite, 0) AS surplus
        FROM stock_locations sl
        LEFT JOIN stock_par_location spl ON spl.produit_id = r.id AND spl.location_id = sl.id
        LEFT JOIN (SELECT location_id, SUM(quantite) AS net
                   FROM mouvements_stock WHERE produit_id = r.id
                   GROUP BY location_id) m ON m.location_id = sl.id
        WHERE sl.actif
          AND COALESCE(m.net, 0) - COALESCE(spl.quantite, 0) > 0
        ORDER BY surplus DESC, sl.id
      LOOP
        EXIT WHEN v_reste = 0;
        v_prend := LEAST(v_reste, l.surplus);
        v_cout := CASE WHEN l.cmp > 0 THEN l.cmp ELSE r.prix_achat END;
        INSERT INTO stock_par_location (produit_id, location_id, quantite, cmp)
        VALUES (r.id, l.location_id, v_prend, v_cout)
        ON CONFLICT (produit_id, location_id) DO UPDATE
          SET quantite = stock_par_location.quantite + EXCLUDED.quantite,
              cmp = CASE WHEN stock_par_location.cmp > 0 THEN stock_par_location.cmp ELSE EXCLUDED.cmp END,
              updated_at = CURRENT_TIMESTAMP;
        INSERT INTO mouvements_stock
          (produit_id, type_mouvement, quantite, stock_avant, stock_apres, raison, reference_liee, location_id)
        VALUES (r.id, 'ajustement', v_prend, l.quantite, l.quantite + v_prend,
                'Reprise de stock (10-A) : stock sans emplacement, rangé d''après les mouvements',
                'REPRISE-10A', l.location_id);
        v_reste := v_reste - v_prend;
      END LOOP;

      -- Le stock d'un emplacement inactif existe : il n'est pas compté dans
      -- le total (par choix), mais un emplacement désactivé sans recalcul
      -- laissait le total le compter. Ce n'est pas un stock à ranger une
      -- seconde fois : le recalage final suffit.
      v_reste := GREATEST(v_reste - COALESCE((SELECT SUM(spl.quantite)
                                              FROM stock_par_location spl
                                              JOIN stock_locations sl ON sl.id = spl.location_id AND NOT sl.actif
                                              WHERE spl.produit_id = r.id), 0), 0);

      IF v_reste > 0 THEN
        SELECT COALESCE(spl.quantite, 0) AS quantite, COALESCE(spl.cmp, 0) AS cmp INTO l
        FROM (SELECT 1) un
        LEFT JOIN stock_par_location spl ON spl.produit_id = r.id AND spl.location_id = v_principal;
        v_cout := CASE WHEN l.cmp > 0 THEN l.cmp ELSE r.prix_achat END;
        INSERT INTO stock_par_location (produit_id, location_id, quantite, cmp)
        VALUES (r.id, v_principal, v_reste, v_cout)
        ON CONFLICT (produit_id, location_id) DO UPDATE
          SET quantite = stock_par_location.quantite + EXCLUDED.quantite,
              cmp = CASE WHEN stock_par_location.cmp > 0 THEN stock_par_location.cmp ELSE EXCLUDED.cmp END,
              updated_at = CURRENT_TIMESTAMP;
        INSERT INTO mouvements_stock
          (produit_id, type_mouvement, quantite, stock_avant, stock_apres, raison, reference_liee, location_id)
        VALUES (r.id, 'ajustement', v_reste, l.quantite, l.quantite + v_reste,
                'Reprise de stock (10-A) : stock sans emplacement ni mouvement, rangé à l''emplacement principal',
                'REPRISE-10A', v_principal);
      END IF;

    ELSE
      v_reste := -v_reste;
      FOR l IN
        SELECT spl.location_id, spl.quantite,
               spl.quantite - COALESCE(m.net, 0) AS exces
        FROM stock_par_location spl
        JOIN stock_locations sl ON sl.id = spl.location_id AND sl.actif
        LEFT JOIN (SELECT location_id, SUM(quantite) AS net
                   FROM mouvements_stock WHERE produit_id = r.id
                   GROUP BY location_id) m ON m.location_id = spl.location_id
        WHERE spl.produit_id = r.id AND spl.quantite > 0
        ORDER BY GREATEST(spl.quantite - COALESCE(m.net, 0), 0) DESC, spl.quantite DESC, spl.location_id
      LOOP
        EXIT WHEN v_reste = 0;
        v_prend := LEAST(v_reste, l.quantite);
        UPDATE stock_par_location
        SET quantite = quantite - v_prend, updated_at = CURRENT_TIMESTAMP
        WHERE produit_id = r.id AND location_id = l.location_id;
        INSERT INTO mouvements_stock
          (produit_id, type_mouvement, quantite, stock_avant, stock_apres, raison, reference_liee, location_id)
        VALUES (r.id, 'ajustement', -v_prend, l.quantite, l.quantite - v_prend,
                'Reprise de stock (10-A) : vente déduite du total seul, retirée de l''emplacement',
                'REPRISE-10A', l.location_id);
        v_reste := v_reste - v_prend;
      END LOOP;
    END IF;
  END LOOP;

  -- Recalage : ce qui reste en écart (stock total négatif, emplacements
  -- inactifs touchés) suit la somme des emplacements actifs.
  UPDATE produits p
  SET stock = s.somme
  FROM (SELECT p2.id,
               COALESCE((SELECT SUM(spl.quantite)
                         FROM stock_par_location spl
                         JOIN stock_locations sl ON sl.id = spl.location_id AND sl.actif
                         WHERE spl.produit_id = p2.id), 0) AS somme
        FROM produits p2) s
  WHERE s.id = p.id AND p.stock IS DISTINCT FROM s.somme;

  SELECT count(*) INTO v_ecarts
  FROM produits p
  WHERE p.stock IS DISTINCT FROM COALESCE((SELECT SUM(spl.quantite)
                                           FROM stock_par_location spl
                                           JOIN stock_locations sl ON sl.id = spl.location_id AND sl.actif
                                           WHERE spl.produit_id = p.id), 0);
  IF v_ecarts > 0 THEN
    RAISE EXCEPTION 'Reprise du stock (10-A) : % produit(s) encore en écart.', v_ecarts;
  END IF;

  RAISE NOTICE 'Reprise du stock (10-A) : % produit(s) repris (mouvements REPRISE-10A).', v_repris;
END $$;
