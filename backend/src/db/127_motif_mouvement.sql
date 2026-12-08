-- Lot 12-D/1 : un ajustement dit pourquoi.
--
-- Avant : « Ajuster » prenait un texte libre (ou rien par l'API) ; impossible de
-- compter la casse ou le vol du mois. Après : `mouvements_stock.motif_code`,
-- choisi dans une liste ; le texte reste en complément (`raison`).
--   casse, vol, perime, consommation, don : sortie du stock ;
--   trouve : entrée ; erreur : l'un ou l'autre ;
--   inventaire : écrit par la validation d'un inventaire, jamais saisi.
-- NULL pour les mouvements qui ne sont pas des corrections (vente, réception…)
-- et pour les ajustements d'avant ce lot.

ALTER TABLE public.mouvements_stock
  ADD COLUMN IF NOT EXISTS motif_code text;

ALTER TABLE public.mouvements_stock DROP CONSTRAINT IF EXISTS mouvements_stock_motif_code_check;
ALTER TABLE public.mouvements_stock ADD CONSTRAINT mouvements_stock_motif_code_check
  CHECK ((motif_code IS NULL) OR (motif_code = ANY (ARRAY['casse'::text, 'vol'::text, 'perime'::text, 'erreur'::text, 'consommation'::text, 'don'::text, 'trouve'::text, 'inventaire'::text])));

COMMENT ON COLUMN public.mouvements_stock.motif_code IS
  'Motif d''une correction de stock (lot 12-D) : casse, vol, perime, consommation, don (sorties), trouve (entrée), erreur, inventaire (validation d''un inventaire). NULL : mouvement qui n''est pas une correction, ou antérieur.';

-- Les écarts d'inventaire déjà validés gardent leur origine.
UPDATE public.mouvements_stock m
   SET motif_code = 'inventaire'
  FROM public.inventaire_lignes l
 WHERE l.mouvement_id = m.id
   AND m.motif_code IS NULL;
