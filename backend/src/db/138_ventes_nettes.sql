-- 138_ventes_nettes.sql
--
-- Lot 05-D : le retour baisse le chiffre d'affaires et la marge (fiche 05,
-- D6). Avant le lot, aucun rapport ne lisait `factures_avoir` : une vente de
-- 14 000 rendue, avoir fait et remboursé, restait 14 000 de chiffre
-- d'affaires et 8 000 de marge.
--
-- `ventes_nettes` : seule définition du chiffre d'affaires et de la marge,
-- lue par tous les rapports (compte de résultat, marges, catégories,
-- produits, accueil, tendances, prévision, comparaison annuelle, tableau
-- consolidé, statistiques des factures, plus vendus, meilleurs clients).
-- Une ligne par ligne de pièce :
--   * facture non annulée et non supprimée : ses lignes (montant, quantité,
--     coût = quantité × coût figé de la ligne) et une ligne d'en-tête
--     (`ligne_id` NULL) qui porte l'écart total − Σ lignes (remise sur le
--     total des factures d'avant le lot 03-B ; 0 sinon) ;
--   * avoir validé ou utilisé, non supprimé, daté de son jour (`date_avoir`) :
--     ses lignes en négatif et son écart d'en-tête. Une ligne d'avoir né d'un
--     retour qui porte un produit rend aussi la quantité et le coût de
--     l'article revenu en stock (coût de la ligne vendue `parent_ligne_id`,
--     sinon coût moyen du produit sur la facture d'origine) ; une ligne
--     d'avoir libre (geste commercial) ne rend ni quantité ni coût : la marge
--     baisse de tout son montant ;
--   * un avoir dont la facture d'origine est annulée ou supprimée ne compte
--     pas : la vente est déjà hors du chiffre d'affaires (pas de double
--     déduction).
-- Σ montant = Σ total des factures comptées − Σ total des avoirs comptés
-- (rapprochement contrôlé par verifier-base.mjs).
--
-- Rien n'est écrit : les avoirs existants comptent dès la migration, chacun à
-- sa date. L'écriture comptable de l'avoir (débit 701, crédit 411) est
-- absorbée par le journal calculé du lot 22-C.
-- NOTICE : avoirs déduits, avoirs laissés de côté (facture d'origine annulée
-- ou supprimée), lignes de retour dont le coût n'est pas retrouvé.

CREATE OR REPLACE VIEW public.ventes_nettes AS
 SELECT 'facture'::text AS origine,
    f.id AS piece_id,
    (f.numero_facture)::text AS numero,
    f.id AS facture_id,
    (f.date_facture)::date AS jour,
    f.tiers_id,
    f.location_id,
    dl.id AS ligne_id,
    dl.produit_id,
    (dl.quantite)::numeric AS quantite,
    dl.total_ligne AS montant,
    ((dl.quantite)::numeric * COALESCE(dl.prix_achat_unitaire, (0)::numeric)) AS cout
   FROM (public.factures f
     JOIN public.document_lignes dl ON ((((dl.document_type)::text = 'facture'::text) AND (dl.document_id = f.id))))
  WHERE (((f.statut)::text <> 'annulee'::text) AND (f.deleted_at IS NULL))
UNION ALL
 SELECT 'facture'::text AS origine,
    f.id AS piece_id,
    (f.numero_facture)::text AS numero,
    f.id AS facture_id,
    (f.date_facture)::date AS jour,
    f.tiers_id,
    f.location_id,
    NULL::integer AS ligne_id,
    NULL::integer AS produit_id,
    (0)::numeric AS quantite,
    (f.total - COALESCE(( SELECT sum(dl.total_ligne) AS sum
           FROM public.document_lignes dl
          WHERE (((dl.document_type)::text = 'facture'::text) AND (dl.document_id = f.id))), (0)::numeric)) AS montant,
    (0)::numeric AS cout
   FROM public.factures f
  WHERE (((f.statut)::text <> 'annulee'::text) AND (f.deleted_at IS NULL))
UNION ALL
 SELECT 'avoir'::text AS origine,
    fa.id AS piece_id,
    (fa.numero_avoir)::text AS numero,
    fa.facture_origine_id AS facture_id,
    fa.date_avoir AS jour,
    fa.tiers_id,
    COALESCE(fa.location_id, fo.location_id) AS location_id,
    dl.id AS ligne_id,
    dl.produit_id,
        CASE
            WHEN ((fa.retour_id IS NOT NULL) AND (dl.produit_id IS NOT NULL)) THEN (- (dl.quantite)::numeric)
            ELSE (0)::numeric
        END AS quantite,
    (- dl.total_ligne) AS montant,
        CASE
            WHEN ((fa.retour_id IS NOT NULL) AND (dl.produit_id IS NOT NULL)) THEN (- round(((dl.quantite)::numeric * COALESCE(( SELECT pl.prix_achat_unitaire
               FROM public.document_lignes pl
              WHERE ((pl.id = dl.parent_ligne_id) AND ((pl.document_type)::text = 'facture'::text))), ( SELECT (sum(((ol.quantite)::numeric * COALESCE(ol.prix_achat_unitaire, (0)::numeric))) / (NULLIF(sum(ol.quantite), 0))::numeric)
               FROM public.document_lignes ol
              WHERE (((ol.document_type)::text = 'facture'::text) AND (ol.document_id = fa.facture_origine_id) AND (ol.produit_id = dl.produit_id))), (0)::numeric)), 2))
            ELSE (0)::numeric
        END AS cout
   FROM ((public.factures_avoir fa
     JOIN public.document_lignes dl ON ((((dl.document_type)::text = 'avoir'::text) AND (dl.document_id = fa.id))))
     LEFT JOIN public.factures fo ON ((fo.id = fa.facture_origine_id)))
  WHERE (((fa.statut)::text = ANY ((ARRAY['valide'::character varying, 'utilise'::character varying])::text[])) AND (fa.deleted_at IS NULL) AND ((fa.facture_origine_id IS NULL) OR (((fo.statut)::text <> 'annulee'::text) AND (fo.deleted_at IS NULL))))
UNION ALL
 SELECT 'avoir'::text AS origine,
    fa.id AS piece_id,
    (fa.numero_avoir)::text AS numero,
    fa.facture_origine_id AS facture_id,
    fa.date_avoir AS jour,
    fa.tiers_id,
    COALESCE(fa.location_id, fo.location_id) AS location_id,
    NULL::integer AS ligne_id,
    NULL::integer AS produit_id,
    (0)::numeric AS quantite,
    (- (fa.total - COALESCE(( SELECT sum(dl.total_ligne) AS sum
           FROM public.document_lignes dl
          WHERE (((dl.document_type)::text = 'avoir'::text) AND (dl.document_id = fa.id))), (0)::numeric))) AS montant,
    (0)::numeric AS cout
   FROM (public.factures_avoir fa
     LEFT JOIN public.factures fo ON ((fo.id = fa.facture_origine_id)))
  WHERE (((fa.statut)::text = ANY ((ARRAY['valide'::character varying, 'utilise'::character varying])::text[])) AND (fa.deleted_at IS NULL) AND ((fa.facture_origine_id IS NULL) OR (((fo.statut)::text <> 'annulee'::text) AND (fo.deleted_at IS NULL))));

COMMENT ON VIEW public.ventes_nettes IS
  'Lot 05-D : seule définition du chiffre d''affaires et de la marge. Lignes de facture (non annulée, non supprimée) et lignes d''avoir (validé ou utilisé, daté de son jour) en négatif, plus une ligne d''en-tête par pièce pour l''écart total − Σ lignes. Un avoir de retour rend la quantité et le coût de l''article revenu ; un avoir libre ne rend que son prix. Σ montant = Σ factures comptées − Σ avoirs comptés.';

DO $$
DECLARE
  d record;
  v_ignores text;
  v_sans_cout int;
BEGIN
  SELECT COUNT(DISTINCT v.piece_id) AS n, COALESCE(-SUM(v.montant), 0) AS total
    INTO d
    FROM public.ventes_nettes v
   WHERE v.origine = 'avoir';
  RAISE NOTICE '138 : % avoir(s) déduit(s) du chiffre d''affaires, % F en tout, chacun au jour de l''avoir',
    d.n, replace(to_char(round(d.total), 'FM999,999,999,990'), ',', ' ');

  SELECT string_agg(fa.numero_avoir || ' (facture ' || fo.numero_facture || ')', ', ' ORDER BY fa.id)
    INTO v_ignores
    FROM public.factures_avoir fa
    JOIN public.factures fo ON fo.id = fa.facture_origine_id
   WHERE fa.statut IN ('valide', 'utilise') AND fa.deleted_at IS NULL
     AND (fo.statut = 'annulee' OR fo.deleted_at IS NOT NULL);
  IF v_ignores IS NOT NULL THEN
    RAISE NOTICE '138 : avoirs non déduits, leur facture d''origine est annulée ou supprimée (la vente est déjà hors du chiffre d''affaires) : %', v_ignores;
  END IF;

  SELECT COUNT(*) INTO v_sans_cout
    FROM public.factures_avoir fa
    JOIN public.document_lignes dl ON dl.document_type = 'avoir' AND dl.document_id = fa.id
   WHERE fa.statut IN ('valide', 'utilise') AND fa.deleted_at IS NULL
     AND fa.retour_id IS NOT NULL AND dl.produit_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.document_lignes pl
                      WHERE pl.id = dl.parent_ligne_id AND pl.document_type = 'facture')
     AND NOT EXISTS (SELECT 1 FROM public.document_lignes ol
                      WHERE ol.document_type = 'facture' AND ol.document_id = fa.facture_origine_id
                        AND ol.produit_id = dl.produit_id);
  IF v_sans_cout > 0 THEN
    RAISE NOTICE '138 : % ligne(s) d''avoir de retour dont le coût n''est pas retrouvé (produit absent de la facture d''origine) : la marge perd leur prix entier',
      v_sans_cout;
  END IF;
END $$;
