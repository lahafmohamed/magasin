-- 131_livraison_cumulee.sql — lot 02-A : on ne livre jamais plus que le devis.
--
-- « Livré cumulé » d'une ligne de devis : les unités de ses bons de livraison
-- vivants (non supprimés, non annulés ; à livrer, livrés ou facturés). Une seule
-- définition, lue par l'API (reste à livrer, refus d'un dépassement, état
-- « Livré partiellement »), l'écran et `scripts/verifier-base.mjs`.
--
-- Une ligne de bon rattachée à sa ligne de devis (`parent_ligne_id`, depuis le
-- lot 03-A) compte pour cette ligne. Une ligne d'un bon plus ancien, non
-- rattachée, compte pour les lignes du devis du même produit, dans l'ordre :
-- chacune jusqu'à sa quantité, la dernière prend le surplus (un devis déjà
-- surlivré apparaît avec un reste négatif). Sans cela, un devis livré avant le
-- lot 03-A se livrerait une seconde fois.
--
-- `p_exclure_bl` : le bon qu'on modifie ne compte pas (son nouveau contenu le
-- remplace). `p_statuts` : seulement les bons de ces statuts — `{livre,facture}`
-- donne ce qui est vraiment sorti, pour l'état « Livré partiellement » du devis.

CREATE OR REPLACE FUNCTION public.devis_livraison(
  p_devis_id integer,
  p_exclure_bl integer DEFAULT NULL,
  p_statuts text[] DEFAULT NULL
)
RETURNS TABLE (devis_ligne_id integer, produit_id integer, quantite integer, livre integer)
LANGUAGE sql STABLE
AS $$
  WITH bons AS (
    SELECT b.id
      FROM bons_livraison b
     WHERE b.devis_id = p_devis_id
       AND b.deleted_at IS NULL
       AND b.statut <> 'annule'
       AND (p_exclure_bl IS NULL OR b.id <> p_exclure_bl)
       AND (p_statuts IS NULL OR b.statut::text = ANY (p_statuts))
  ),
  lie AS (
    SELECT l.parent_ligne_id AS ligne_id, SUM(COALESCE(l.quantite_livree, l.quantite))::integer AS qte
      FROM document_lignes l
      JOIN bons ON bons.id = l.document_id
     WHERE l.document_type = 'bl' AND l.parent_ligne_id IS NOT NULL
     GROUP BY l.parent_ligne_id
  ),
  non_lie AS (
    SELECT l.produit_id, SUM(COALESCE(l.quantite_livree, l.quantite))::integer AS qte
      FROM document_lignes l
      JOIN bons ON bons.id = l.document_id
     WHERE l.document_type = 'bl' AND l.parent_ligne_id IS NULL AND l.produit_id IS NOT NULL
     GROUP BY l.produit_id
  ),
  lignes AS (
    SELECT dl.id,
           dl.produit_id,
           dl.quantite,
           COALESCE(lie.qte, 0) AS livre_lie,
           COALESCE(nl.qte, 0) AS non_lie,
           GREATEST(dl.quantite - COALESCE(lie.qte, 0), 0) AS place,
           COALESCE(SUM(GREATEST(dl.quantite - COALESCE(lie.qte, 0), 0)) OVER (
             PARTITION BY dl.produit_id ORDER BY dl.id
             ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
           ), 0) AS place_avant,
           ROW_NUMBER() OVER (PARTITION BY dl.produit_id ORDER BY dl.id DESC) = 1 AS derniere
      FROM document_lignes dl
      LEFT JOIN lie ON lie.ligne_id = dl.id
      LEFT JOIN non_lie nl ON nl.produit_id = dl.produit_id
     WHERE dl.document_type = 'devis' AND dl.document_id = p_devis_id
  )
  SELECT lignes.id,
         lignes.produit_id,
         lignes.quantite,
         (lignes.livre_lie + CASE
            WHEN lignes.non_lie <= lignes.place_avant THEN 0
            WHEN lignes.derniere THEN lignes.non_lie - lignes.place_avant
            ELSE LEAST(lignes.place, lignes.non_lie - lignes.place_avant)
          END)::integer
    FROM lignes
   ORDER BY lignes.id;
$$;

COMMENT ON FUNCTION public.devis_livraison(integer, integer, text[]) IS
  'Lot 02-A : unités livrées (bons vivants) par ligne de devis ; lignes d''anciens bons non rattachées réparties par produit. Reste = quantite - livre.';
