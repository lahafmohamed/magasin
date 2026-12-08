-- 140 — L'article rendu défectueux ne repart pas en rayon (lot 05-C/2).
--
-- Un retour remettait toujours l'article dans le stock vendable : un
-- ordinateur en panne repartait à la vente (D8). Désormais chaque ligne de
-- retour a un état (`revendable`, `defectueux`) et chaque boutique a son
-- emplacement « Défectueux » (type `defectueux`, rattaché à sa boutique par
-- `boutique_id`) :
--   - il naît avec la boutique et suit son nom, son adresse et son état
--     (trigger `trg_sync_emplacement_defectueux`) ; une boutique ne se
--     désactive pas tant que son Défectueux contient des articles ;
--   - son stock ne se vend pas : `produits.stock` (stock affiché, alertes,
--     réapprovisionnement) ne le compte plus — `stock_vendable()` est la
--     seule définition du stock vendable d'un produit ;
--   - sa valeur sort de la valeur vendable : `valeur_stock_au_cout()` sans
--     emplacement ne le compte plus, `valeur_stock_defectueux()` le donne à
--     part ; avec un emplacement donné, chacun garde sa valeur.
--
-- Base neuve : ci-baseline.sql porte les mêmes définitions (marqueur 140).

-- 1. Le type « defectueux » et le rattachement à la boutique.
ALTER TABLE stock_locations DROP CONSTRAINT IF EXISTS stock_locations_location_type_check;
ALTER TABLE stock_locations
  ADD CONSTRAINT stock_locations_location_type_check
  CHECK (location_type IN ('depot', 'magasin', 'defectueux'));

ALTER TABLE stock_locations ADD COLUMN IF NOT EXISTS boutique_id integer;

DO $$
BEGIN
  -- Comme sa caisse (magasins_location_id_fkey) : supprimer une boutique —
  -- jamais par l'application, qui la désactive — emporte son Défectueux.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stock_locations_boutique_id_fkey') THEN
    ALTER TABLE stock_locations
      ADD CONSTRAINT stock_locations_boutique_id_fkey FOREIGN KEY (boutique_id)
      REFERENCES stock_locations(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stock_locations_defectueux_boutique') THEN
    ALTER TABLE stock_locations
      ADD CONSTRAINT stock_locations_defectueux_boutique
      CHECK ((location_type = 'defectueux') = (boutique_id IS NOT NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stock_locations_defectueux_non_principal') THEN
    ALTER TABLE stock_locations
      ADD CONSTRAINT stock_locations_defectueux_non_principal
      CHECK (location_type <> 'defectueux' OR NOT COALESCE(est_principal, false));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS ux_stock_locations_defectueux_boutique
  ON stock_locations (boutique_id) WHERE location_type = 'defectueux';

COMMENT ON COLUMN stock_locations.boutique_id IS
  'Lot 05-C/2 : la boutique d''un emplacement « Défectueux » (type defectueux) ; NULL pour une boutique ou un dépôt.';

-- 2. L'état de l'article rendu.
ALTER TABLE retour_lignes ADD COLUMN IF NOT EXISTS etat varchar(12) DEFAULT 'revendable' NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'retour_lignes_etat_check') THEN
    ALTER TABLE retour_lignes
      ADD CONSTRAINT retour_lignes_etat_check CHECK (etat IN ('revendable', 'defectueux'));
  END IF;
END $$;

COMMENT ON COLUMN retour_lignes.etat IS
  'Lot 05-C/2 : revendable = remis en rayon dans la boutique du retour ; defectueux = rangé dans son emplacement « Défectueux », hors de la vente.';

-- 3. Le stock vendable : emplacements actifs, sauf « Défectueux ».
CREATE OR REPLACE FUNCTION stock_vendable(p_produit_id integer) RETURNS integer
    LANGUAGE sql STABLE
    AS $$
  SELECT COALESCE(SUM(spl.quantite), 0)::integer
  FROM public.stock_par_location spl
  JOIN public.stock_locations sl ON sl.id = spl.location_id
  WHERE spl.produit_id = p_produit_id
    AND sl.actif
    AND sl.location_type <> 'defectueux'
$$;

COMMENT ON FUNCTION stock_vendable(integer) IS
  'Lot 05-C/2 : stock vendable d''un produit (emplacements actifs, hors « Défectueux ») — seule définition, tenue dans produits.stock par les triggers.';

CREATE OR REPLACE FUNCTION update_produits_stock_from_locations() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- Lot 05-C/2 : le stock d'un produit est son stock vendable.
  UPDATE produits
  SET stock = stock_vendable(COALESCE(NEW.produit_id, OLD.produit_id))
  WHERE id = COALESCE(NEW.produit_id, OLD.produit_id);

  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE OR REPLACE FUNCTION sync_produits_stock_emplacement() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE produits p
  SET stock = stock_vendable(p.id)
  WHERE p.id IN (SELECT produit_id FROM stock_par_location WHERE location_id = NEW.id);
  RETURN NEW;
END;
$$;

-- 4. La valeur vendable et la valeur du Défectueux.
CREATE OR REPLACE FUNCTION valeur_stock_au_cout(p_location_id integer DEFAULT NULL::integer) RETURNS numeric
    LANGUAGE sql STABLE
    AS $$
  SELECT COALESCE(SUM(spl.valeur_stock), 0)::numeric(15,2)
  FROM public.stock_par_location spl
  JOIN public.stock_locations sl ON sl.id = spl.location_id AND sl.actif
  JOIN public.produits p ON p.id = spl.produit_id AND p.deleted_at IS NULL
  WHERE (p_location_id IS NULL AND sl.location_type <> 'defectueux')
     OR spl.location_id = p_location_id
$$;

COMMENT ON FUNCTION valeur_stock_au_cout(integer) IS
  'Valeur du stock au coût moyen (CMP) : emplacements actifs, produits non supprimés ; un seul emplacement si donné (lot 15-A). Sans emplacement, la valeur vendable : hors « Défectueux » (lot 05-C/2, voir valeur_stock_defectueux()).';

CREATE OR REPLACE FUNCTION valeur_stock_defectueux() RETURNS numeric
    LANGUAGE sql STABLE
    AS $$
  SELECT COALESCE(SUM(spl.valeur_stock), 0)::numeric(15,2)
  FROM public.stock_par_location spl
  JOIN public.stock_locations sl ON sl.id = spl.location_id AND sl.actif
  JOIN public.produits p ON p.id = spl.produit_id AND p.deleted_at IS NULL
  WHERE sl.location_type = 'defectueux'
$$;

COMMENT ON FUNCTION valeur_stock_defectueux() IS
  'Lot 05-C/2 : valeur au coût des articles rangés dans les emplacements « Défectueux » actifs (hors valeur vendable).';

-- 5. Chaque boutique a son Défectueux, qui la suit.
CREATE OR REPLACE FUNCTION sync_emplacement_defectueux() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_def  stock_locations%ROWTYPE;
  v_code varchar(20);
  v_nom  varchar(100);
BEGIN
  IF NEW.location_type = 'defectueux' THEN
    RETURN NEW;
  END IF;
  v_nom := left('Défectueux · ' || NEW.nom, 100);
  SELECT * INTO v_def FROM stock_locations
   WHERE boutique_id = NEW.id AND location_type = 'defectueux';

  IF v_def.id IS NULL THEN
    IF NEW.location_type = 'magasin' THEN
      v_code := left('DEF-' || NEW.code, 20);
      IF EXISTS (SELECT 1 FROM stock_locations WHERE code = v_code) THEN
        v_code := 'DEF-' || NEW.id;
      END IF;
      INSERT INTO stock_locations (code, nom, adresse, location_type, boutique_id, actif, est_principal)
      VALUES (v_code, v_nom, NEW.adresse, 'defectueux', NEW.id, COALESCE(NEW.actif, true), false);
    END IF;
    RETURN NEW;
  END IF;

  IF v_def.actif AND NOT COALESCE(NEW.actif, true)
     AND EXISTS (SELECT 1 FROM stock_par_location WHERE location_id = v_def.id AND quantite > 0) THEN
    RAISE EXCEPTION 'Le Défectueux de « % » contient encore des articles : sortez-les du stock avant de désactiver la boutique.', NEW.nom
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE stock_locations
     SET nom = v_nom,
         adresse = NEW.adresse,
         actif = COALESCE(NEW.actif, true)
   WHERE id = v_def.id
     AND (nom IS DISTINCT FROM v_nom
          OR adresse IS DISTINCT FROM NEW.adresse
          OR actif IS DISTINCT FROM COALESCE(NEW.actif, true));
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_emplacement_defectueux ON stock_locations;
CREATE TRIGGER trg_sync_emplacement_defectueux
  AFTER INSERT OR UPDATE OF nom, adresse, actif, location_type ON stock_locations
  FOR EACH ROW EXECUTE FUNCTION sync_emplacement_defectueux();

-- 6. Rattrapage : un Défectueux pour chaque boutique qui n'en a pas (active
--    ou non : il prend son état). Une base neuve n'en a pas besoin, le
--    trigger le crée avec sa première boutique.
DO $$
DECLARE
  v_boutique record;
  v_code     varchar(20);
  v_crees    integer := 0;
BEGIN
  FOR v_boutique IN
    SELECT sl.id, sl.code, sl.nom, sl.adresse, sl.actif
      FROM stock_locations sl
     WHERE sl.location_type = 'magasin'
       AND NOT EXISTS (SELECT 1 FROM stock_locations d
                        WHERE d.boutique_id = sl.id AND d.location_type = 'defectueux')
     ORDER BY sl.id
  LOOP
    v_code := left('DEF-' || v_boutique.code, 20);
    IF EXISTS (SELECT 1 FROM stock_locations WHERE code = v_code) THEN
      v_code := 'DEF-' || v_boutique.id;
    END IF;
    INSERT INTO stock_locations (code, nom, adresse, location_type, boutique_id, actif, est_principal)
    VALUES (v_code, left('Défectueux · ' || v_boutique.nom, 100), v_boutique.adresse, 'defectueux',
            v_boutique.id, COALESCE(v_boutique.actif, true), false);
    v_crees := v_crees + 1;
  END LOOP;
  RAISE NOTICE '140 : % emplacement(s) « Défectueux » créé(s), un par boutique ; leur stock ne se vend pas et ne compte ni dans les alertes ni dans la valeur vendable.', v_crees;
END $$;
