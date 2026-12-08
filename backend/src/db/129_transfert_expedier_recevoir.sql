-- 129 · Lot 13-E/1 : un transfert s'expédie, puis se réceptionne.
--
-- Avant : « Exécuter » faisait sortir et entrer le stock d'un seul geste, au
-- bureau. Le dépôt ne pouvait pas dire « c'est parti », la boutique ne pouvait
-- pas dire « il en manque un » : 20 expédiés, 19 arrivés, et le stock de la
-- boutique en comptait 20.
--
-- Après :
--   en_preparation → en_cours (expédié : le stock a quitté le départ, au coût
--   moyen figé sur la ligne) → livre (réceptionné : la quantité reçue entre à
--   l'arrivée au coût figé, le manquant devient une perte « manquant au
--   transfert » reliée au transfert) ; annule avant l'expédition, retourne
--   après (le stock revient au départ, au même coût).
--
-- Les libellés restent ceux de l'enum (`en_cours`, `livre`) : le trigger des
-- demandes, DemandeService et le tableau de bord les lisent. Seul `retourne`
-- est ajouté — ADD VALUE ne peut pas servir dans la transaction qui l'ajoute :
-- rien ici ne le lit ni ne l'écrit.

ALTER TYPE public.transfer_statut_new ADD VALUE IF NOT EXISTS 'retourne';

ALTER TABLE public.stock_transfers
  ADD COLUMN IF NOT EXISTS expedie_par integer,
  ADD COLUMN IF NOT EXISTS expedie_le timestamp without time zone,
  ADD COLUMN IF NOT EXISTS recu_par integer,
  ADD COLUMN IF NOT EXISTS recu_le timestamp without time zone;

COMMENT ON COLUMN public.stock_transfers.expedie_le IS
  'Lot 13-E : date d''expédition. Un transfert en route sans cette date (antérieur à la 129) ne se réceptionne pas.';

ALTER TABLE public.stock_transfer_lignes
  ADD COLUMN IF NOT EXISTS quantite_recue integer,
  ADD COLUMN IF NOT EXISTS cout_unitaire numeric(15,2);

ALTER TABLE public.stock_transfer_lignes DROP CONSTRAINT IF EXISTS stock_transfer_lignes_quantite_recue_check;
ALTER TABLE public.stock_transfer_lignes ADD CONSTRAINT stock_transfer_lignes_quantite_recue_check
  CHECK ((quantite_recue IS NULL) OR ((quantite_recue >= 0) AND (quantite_recue <= quantite_transferee)));

COMMENT ON COLUMN public.stock_transfer_lignes.cout_unitaire IS
  'Lot 13-E : coût moyen du départ à l''expédition ; la réception et le retour entrent à ce coût.';

-- Les transferts déjà livrés ont tout reçu (l'ancien « Exécuter » ne connaissait pas de manquant).
UPDATE public.stock_transfer_lignes l
   SET quantite_recue = l.quantite_transferee
  FROM public.stock_transfers t
 WHERE t.id = l.transfer_id
   AND t.statut::text = 'livre'
   AND l.quantite_recue IS NULL;

-- Motif système du manquant (jamais saisi, comme « inventaire »).
ALTER TABLE public.mouvements_stock DROP CONSTRAINT IF EXISTS mouvements_stock_motif_code_check;
ALTER TABLE public.mouvements_stock ADD CONSTRAINT mouvements_stock_motif_code_check
  CHECK ((motif_code IS NULL) OR (motif_code = ANY (ARRAY['casse'::text, 'vol'::text, 'perime'::text, 'erreur'::text, 'consommation'::text, 'don'::text, 'trouve'::text, 'inventaire'::text, 'manquant_transfert'::text])));
