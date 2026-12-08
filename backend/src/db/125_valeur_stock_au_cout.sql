-- Lot 15-A : une seule valeur du stock.
--
-- La page « Valorisation du stock » additionnait `stock_par_location.valeur_stock`
-- (quantité × coût moyen de chaque site), les Rapports multipliaient le stock
-- total par le prix d'achat du dernier site modifié : 41 250,02 d'un côté,
-- 42 954,57 de l'autre pour le même stock. Les emplacements désactivés étaient
-- comptés par la page.
--
-- Une seule définition, lue par tous : la somme des valeurs (quantité × CMP,
-- tenue par `trg_stock_valeur_invariant`) des emplacements actifs, produits non
-- supprimés ; pour un seul emplacement si on le donne.

CREATE OR REPLACE FUNCTION public.valeur_stock_au_cout(p_location_id integer DEFAULT NULL)
    RETURNS numeric
    LANGUAGE sql
    STABLE
    AS $$
  SELECT COALESCE(SUM(spl.valeur_stock), 0)::numeric(15,2)
  FROM public.stock_par_location spl
  JOIN public.stock_locations sl ON sl.id = spl.location_id AND sl.actif
  JOIN public.produits p ON p.id = spl.produit_id AND p.deleted_at IS NULL
  WHERE p_location_id IS NULL OR spl.location_id = p_location_id
$$;

COMMENT ON FUNCTION public.valeur_stock_au_cout(integer) IS
  'Valeur du stock au coût moyen (CMP) : emplacements actifs, produits non supprimés ; un seul emplacement si donné (lot 15-A).';
