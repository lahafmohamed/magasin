-- 134_retour_ligne_vendue.sql — lot 05-A/2 : on ne rend que ce qui a été
-- vendu, ligne par ligne.
--
-- Chaque ligne de retour est rattachée à la ligne de facture qu'elle rend
-- (`retour_lignes.document_ligne_id`). La quantité rendue se compte par ligne
-- vendue et le montant rendu est celui de cette ligne : un câble vendu sur
-- deux lignes, à 5 000 et à 1 000 F, se rend 5 000 puis 1 000 (avant : le
-- prix moyen, 3 000 et 3 000, et rien ne disait quelle ligne était rendue).
--
-- `retours_par_ligne(facture, retour_exclu)` est la seule définition du rendu
-- d'une ligne de facture, lue par `ReturnService`, `GET /factures/:id` et
-- `scripts/verifier-base.mjs` : les unités des retours non annulés rattachés
-- à la ligne, plus les lignes de retours plus anciens, non rattachées, qui
-- comptent pour les lignes de la facture du même produit, dans l'ordre :
-- chacune jusqu'à sa quantité, la dernière prend le surplus (une ligne déjà
-- rendue au-delà de la vente apparaît avec un reste négatif). Même règle que
-- `devis_livraison()` (131) pour les anciens bons.
--
-- Rattrapage : une ligne de retour d'avant le lot dont la facture n'a qu'une
-- ligne de ce produit y est rattachée, sans ambiguïté. Les autres (même
-- produit sur plusieurs lignes de la facture) restent non rattachées et
-- comptent par la répartition ci-dessus. Aucune quantité ni aucun montant de
-- retour n'est réécrit. Rejouable.
--
-- `trg_retour_ligne_vendue` refuse un rattachement à une ligne d'une autre
-- facture ou d'un autre produit (SQLSTATE HK422, l'API répond 422) ; un lien
-- NULL reste permis pour les lignes d'avant. L'avoir d'un retour rattache
-- chacune de ses lignes à la ligne vendue (`document_lignes.parent_ligne_id`,
-- comme une ligne de bon à sa ligne de devis).

ALTER TABLE public.retour_lignes ADD COLUMN IF NOT EXISTS document_ligne_id integer;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'retour_lignes_document_ligne_id_fkey') THEN
    ALTER TABLE public.retour_lignes
      ADD CONSTRAINT retour_lignes_document_ligne_id_fkey
      FOREIGN KEY (document_ligne_id) REFERENCES public.document_lignes(id) ON DELETE RESTRICT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_retour_lignes_document_ligne ON public.retour_lignes USING btree (document_ligne_id);

COMMENT ON COLUMN public.retour_lignes.document_ligne_id IS
  'Lot 05-A/2 : la ligne de facture rendue. NULL pour une ligne d''avant le lot que le rattrapage n''a pas pu rattacher (même produit sur plusieurs lignes).';


CREATE OR REPLACE FUNCTION public.retour_ligne_vendue() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.document_ligne_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM document_lignes dl
     WHERE dl.id = NEW.document_ligne_id
       AND dl.document_type = 'facture'
       AND dl.document_id = NEW.facture_id
       AND dl.produit_id = NEW.produit_id
  ) THEN
    RAISE EXCEPTION 'Une ligne de retour rend une ligne de sa facture, du même produit.'
      USING ERRCODE = 'HK422';
  END IF;
  RETURN NEW;
END;
$$;

-- Rejouée, la migration remplace son trigger ; la première fois il n'y a rien
-- à retirer (un DROP TRIGGER IF EXISTS imprimerait une NOTICE de plus, et
-- l'opérateur lit celles de cette migration).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_trigger
              WHERE tgname = 'trg_retour_ligne_vendue'
                AND tgrelid = 'public.retour_lignes'::regclass) THEN
    DROP TRIGGER trg_retour_ligne_vendue ON public.retour_lignes;
  END IF;
END
$$;
CREATE TRIGGER trg_retour_ligne_vendue
  BEFORE INSERT OR UPDATE OF document_ligne_id, facture_id, produit_id ON public.retour_lignes
  FOR EACH ROW EXECUTE FUNCTION public.retour_ligne_vendue();


CREATE OR REPLACE FUNCTION public.retours_par_ligne(
  p_facture_id integer,
  p_exclure_retour integer DEFAULT NULL
)
RETURNS TABLE (ligne_id integer, produit_id integer, quantite integer, prix_unitaire numeric, total_ligne numeric, rendu integer)
LANGUAGE sql STABLE
AS $$
  WITH rl AS (
    SELECT l.document_ligne_id, l.produit_id, l.quantite
      FROM retour_lignes l
      JOIN retours r ON r.id = l.retour_id
     WHERE l.facture_id = p_facture_id
       AND r.statut IS DISTINCT FROM 'annule'
       AND (p_exclure_retour IS NULL OR r.id <> p_exclure_retour)
  ),
  lie AS (
    SELECT rl.document_ligne_id AS ligne_id, SUM(rl.quantite)::integer AS qte
      FROM rl
     WHERE rl.document_ligne_id IS NOT NULL
     GROUP BY rl.document_ligne_id
  ),
  non_lie AS (
    SELECT rl.produit_id, SUM(rl.quantite)::integer AS qte
      FROM rl
     WHERE rl.document_ligne_id IS NULL
     GROUP BY rl.produit_id
  ),
  lignes AS (
    SELECT dl.id,
           dl.produit_id,
           dl.quantite,
           dl.prix_unitaire,
           dl.total_ligne,
           COALESCE(lie.qte, 0) AS rendu_lie,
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
     WHERE dl.document_type = 'facture'
       AND dl.document_id = p_facture_id
  )
  SELECT lignes.id,
         lignes.produit_id,
         lignes.quantite,
         lignes.prix_unitaire,
         lignes.total_ligne,
         (lignes.rendu_lie + CASE
            WHEN lignes.non_lie <= lignes.place_avant THEN 0
            WHEN lignes.derniere THEN lignes.non_lie - lignes.place_avant
            ELSE LEAST(lignes.place, lignes.non_lie - lignes.place_avant)
          END)::integer
    FROM lignes
   ORDER BY lignes.id;
$$;

COMMENT ON FUNCTION public.retours_par_ligne(integer, integer) IS
  'Lot 05-A/2 : unités rendues (retours non annulés) par ligne d''une facture (une ligne sans produit ne se rend pas : 0) ; lignes de retours d''avant non rattachées réparties par produit. Reste = quantite - rendu.';


-- L'avoir d'un retour : même fonction que la 106, ses lignes gardent en plus
-- la ligne vendue qu'elles créditent.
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


-- Rattrapage : les lignes de retour d'avant le lot dont le produit n'est que
-- sur une ligne de leur facture.
DO $$
DECLARE
  n_lies integer;
  n_restes integer;
BEGIN
  WITH uniques AS (
    SELECT rl.id AS retour_ligne_id, MIN(dl.id) AS ligne_id
      FROM retour_lignes rl
      JOIN document_lignes dl
        ON dl.document_type = 'facture'
       AND dl.document_id = rl.facture_id
       AND dl.produit_id = rl.produit_id
     WHERE rl.document_ligne_id IS NULL
     GROUP BY rl.id
    HAVING COUNT(*) = 1
  ), lies AS (
    UPDATE retour_lignes rl
       SET document_ligne_id = u.ligne_id
      FROM uniques u
     WHERE rl.id = u.retour_ligne_id
    RETURNING rl.id
  )
  SELECT count(*) INTO n_lies FROM lies;

  SELECT count(*) INTO n_restes FROM retour_lignes WHERE document_ligne_id IS NULL;

  IF n_lies > 0 OR n_restes > 0 THEN
    RAISE NOTICE '134 : % ligne(s) de retour rattachée(s) à leur ligne vendue ; % sans rattachement (même produit sur plusieurs lignes de la facture, ou produit absent de la facture), comptée(s) par produit dans l''ordre des lignes', n_lies, n_restes;
  END IF;
END $$;
