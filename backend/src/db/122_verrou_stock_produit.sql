-- Lot 10-A/2 — Verrou : le stock d'un produit n'a plus qu'une source.
--
-- Après la reprise (121), `produits.stock` n'est plus qu'un cache de la somme
-- des emplacements actifs, tenu par `trg_sync_produits_stock`. Ce trigger
-- refuse toute autre écriture du total : une écriture directe
-- (`UPDATE produits SET stock = …`, ou un produit créé avec un stock) recréerait
-- un stock qui n'est dans aucun emplacement. Le stock entre et sort par un
-- mouvement à un emplacement (vente, réception, transfert, ajustement).
--
-- Les écritures légitimes viennent d'un trigger (profondeur ≥ 2) : la synchro
-- depuis `stock_par_location`, et celle d'un emplacement activé ou désactivé
-- (ci-dessous : son stock entre dans le total, ou en sort).

CREATE OR REPLACE FUNCTION public.produits_stock_verrou() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF COALESCE(NEW.stock, 0) <> 0 THEN
      RAISE EXCEPTION 'Stock d''un produit : il entre par un mouvement à un emplacement, pas à la création (produit %).', NEW.reference
        USING ERRCODE = 'check_violation',
              HINT = 'Créer le produit à 0, puis un mouvement « Stock initial » à un emplacement.';
    END IF;
  ELSIF NEW.stock IS DISTINCT FROM OLD.stock THEN
    RAISE EXCEPTION 'Stock d''un produit : il change par un mouvement à un emplacement, jamais directement (produit %).', NEW.reference
      USING ERRCODE = 'check_violation',
            HINT = 'Passer par stock_par_location (vente, réception, transfert, ajustement).';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_produits_stock_verrou ON public.produits;
CREATE TRIGGER trg_produits_stock_verrou
  BEFORE INSERT OR UPDATE OF stock ON public.produits
  FOR EACH ROW EXECUTE FUNCTION public.produits_stock_verrou();

-- Un emplacement activé ou désactivé : le total de ses produits suit (il ne
-- compte que les emplacements actifs).
CREATE OR REPLACE FUNCTION public.sync_produits_stock_emplacement() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE produits p
  SET stock = COALESCE((SELECT SUM(spl.quantite)
                        FROM stock_par_location spl
                        JOIN stock_locations sl ON sl.id = spl.location_id AND sl.actif
                        WHERE spl.produit_id = p.id), 0)
  WHERE p.id IN (SELECT produit_id FROM stock_par_location WHERE location_id = NEW.id);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_produits_stock_emplacement ON public.stock_locations;
CREATE TRIGGER trg_sync_produits_stock_emplacement
  AFTER UPDATE OF actif ON public.stock_locations
  FOR EACH ROW WHEN (OLD.actif IS DISTINCT FROM NEW.actif)
  EXECUTE FUNCTION public.sync_produits_stock_emplacement();
