-- Lot 15-C : chaque mouvement de stock garde son coût.
--
-- Avant : un mouvement disait combien d'unités, jamais combien elles valaient ;
-- rien ne permettait de justifier la valeur du stock d'un site.
--
-- Après : chaque mouvement porte sa valeur (signée), son coût unitaire, le coût
-- moyen du site après lui, et son auteur quand l'application le connaît.
-- La valeur n'est pas recalculée par chaque écran (quantité × coût) : c'est la
-- variation de `stock_par_location.valeur_stock` que le mouvement a causée,
-- arrondi du coût moyen compris (22 × 1 590,91 = 35 000,02 pour 35 000 de
-- marchandise). Ainsi, pour chaque ligne de stock :
--     valeur d'ouverture + Σ valeur des mouvements = valeur_stock.
--
-- Mécanique, entièrement dans la base (aucun chemin ne peut l'oublier) :
--   1. `trg_stock_valeur_en_attente` (AFTER, sur stock_par_location) note la
--      variation de quantité et de valeur de chaque ligne dans un réglage
--      local à la transaction (`hitek.valeur_en_attente`, JSON) — les
--      connexions sont partagées, rien ne survit au COMMIT ;
--   2. `trg_mouvement_valeur` (BEFORE INSERT, sur mouvements_stock) prend sa
--      part de cette variation : toute si la quantité correspond, au prorata
--      si plusieurs lignes d'une même pièce se partagent une seule mise à jour
--      (une facture avec deux lignes du même produit), rien (NULL) si aucune
--      variation n'attend — jamais d'erreur : un mouvement saisi à la main
--      (scripts de banc) passe tel quel.
--
-- Un changement de valeur sans changement de quantité (correction du coût,
-- lot 10-B) s'écrit en mouvement `reevaluation` de quantité 0.

-- 1. Colonnes ----------------------------------------------------------------
ALTER TABLE public.mouvements_stock
  ADD COLUMN IF NOT EXISTS valeur numeric(15,2),
  ADD COLUMN IF NOT EXISTS cout_unitaire numeric(15,2),
  ADD COLUMN IF NOT EXISTS cmp_apres numeric(15,2),
  ADD COLUMN IF NOT EXISTS utilisateur_id integer;

COMMENT ON COLUMN public.mouvements_stock.valeur IS
  'Variation de la valeur du stock du site causée par ce mouvement (signée), lot 15-C. NULL : mouvement antérieur ou sans variation enregistrée.';
COMMENT ON COLUMN public.mouvements_stock.cout_unitaire IS
  'Valeur / quantité, arrondie (lot 15-C).';
COMMENT ON COLUMN public.mouvements_stock.cmp_apres IS
  'Coût moyen (CMP) du site après ce mouvement (lot 15-C).';
COMMENT ON COLUMN public.mouvements_stock.utilisateur_id IS
  'Auteur du geste quand l''application le connaît (réglage transactionnel hitek.acteur_id), sans clé étrangère : un compte supprimé garde ses mouvements.';

-- 2. Type « reevaluation » (quantité 0, valeur seule) ---------------------------
ALTER TABLE public.mouvements_stock DROP CONSTRAINT IF EXISTS mouvements_stock_type_mouvement_check;
ALTER TABLE public.mouvements_stock ADD CONSTRAINT mouvements_stock_type_mouvement_check
  CHECK ((type_mouvement)::text = ANY (ARRAY['vente'::text, 'ajustement'::text, 'retour'::text, 'commande'::text, 'perte'::text, 'autre'::text, 'transfert'::text, 'reevaluation'::text]));

-- 3. Valeur d'ouverture : ce que valait chaque ligne de stock avant 15-C -------
CREATE TABLE IF NOT EXISTS public.stock_valeur_ouverture (
    produit_id integer NOT NULL,
    location_id integer NOT NULL,
    quantite integer NOT NULL,
    valeur numeric(15,2) NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT stock_valeur_ouverture_pkey PRIMARY KEY (produit_id, location_id)
);

COMMENT ON TABLE public.stock_valeur_ouverture IS
  'Valeur de chaque ligne de stock au passage du lot 15-C : ouverture + somme des valeurs des mouvements = valeur_stock (contrôle de verifier-base.mjs).';

INSERT INTO public.stock_valeur_ouverture (produit_id, location_id, quantite, valeur)
SELECT produit_id, location_id, quantite, COALESCE(valeur_stock, 0)
FROM public.stock_par_location
ON CONFLICT (produit_id, location_id) DO NOTHING;

-- 4. Variation en attente (stock_par_location) ----------------------------------
CREATE OR REPLACE FUNCTION public.noter_valeur_en_attente() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_produit integer := COALESCE(NEW.produit_id, OLD.produit_id);
  v_location integer := COALESCE(NEW.location_id, OLD.location_id);
  dq integer := COALESCE(NEW.quantite, 0) - COALESCE(OLD.quantite, 0);
  dv numeric := COALESCE(NEW.valeur_stock, 0) - COALESCE(OLD.valeur_stock, 0);
  cle text;
  attente jsonb;
  courant jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    dq := -COALESCE(OLD.quantite, 0);
    dv := -COALESCE(OLD.valeur_stock, 0);
  ELSIF TG_OP = 'INSERT' THEN
    dq := COALESCE(NEW.quantite, 0);
    dv := COALESCE(NEW.valeur_stock, 0);
  END IF;
  IF dq = 0 AND dv = 0 THEN
    RETURN NULL;
  END IF;
  cle := v_produit || ':' || v_location;
  attente := COALESCE(NULLIF(current_setting('hitek.valeur_en_attente', true), '')::jsonb, '{}'::jsonb);
  courant := COALESCE(attente -> cle, '[0, 0]'::jsonb);
  attente := jsonb_set(
    attente, ARRAY[cle],
    jsonb_build_array((courant ->> 0)::integer + dq, (courant ->> 1)::numeric + dv)
  );
  PERFORM set_config('hitek.valeur_en_attente', attente::text, true);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_stock_valeur_en_attente ON public.stock_par_location;
CREATE TRIGGER trg_stock_valeur_en_attente
  AFTER INSERT OR DELETE OR UPDATE ON public.stock_par_location
  FOR EACH ROW EXECUTE FUNCTION public.noter_valeur_en_attente();

-- 5. Le mouvement prend sa part ------------------------------------------------
CREATE OR REPLACE FUNCTION public.valoriser_mouvement() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  cle text;
  attente jsonb;
  courant jsonb;
  pq integer;
  pv numeric;
  part numeric;
  acteur text;
BEGIN
  acteur := current_setting('hitek.acteur_id', true);
  IF NEW.utilisateur_id IS NULL AND acteur ~ '^[0-9]{1,9}$' THEN
    NEW.utilisateur_id := acteur::integer;
  END IF;

  IF NEW.valeur IS NOT NULL OR NEW.location_id IS NULL OR NEW.produit_id IS NULL THEN
    RETURN NEW;
  END IF;

  cle := NEW.produit_id || ':' || NEW.location_id;
  attente := NULLIF(current_setting('hitek.valeur_en_attente', true), '')::jsonb;
  courant := attente -> cle;
  IF courant IS NULL THEN
    RETURN NEW;
  END IF;
  pq := (courant ->> 0)::integer;
  pv := (courant ->> 1)::numeric;

  IF NEW.quantite = pq THEN
    part := pv;
    attente := attente - cle;
  ELSIF pq <> 0 AND NEW.quantite <> 0 AND sign(NEW.quantite) = sign(pq) AND abs(NEW.quantite) < abs(pq) THEN
    part := round(pv * NEW.quantite / pq, 2);
    attente := jsonb_set(attente, ARRAY[cle], jsonb_build_array(pq - NEW.quantite, pv - part));
  ELSE
    -- La quantité ne correspond pas à la variation en attente : on ne devine pas.
    RETURN NEW;
  END IF;

  PERFORM set_config('hitek.valeur_en_attente', attente::text, true);
  NEW.valeur := round(part, 2);
  IF NEW.quantite <> 0 THEN
    NEW.cout_unitaire := round(abs(part) / abs(NEW.quantite), 2);
  END IF;
  SELECT spl.cmp INTO NEW.cmp_apres
  FROM public.stock_par_location spl
  WHERE spl.produit_id = NEW.produit_id AND spl.location_id = NEW.location_id;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_mouvement_valeur ON public.mouvements_stock;
CREATE TRIGGER trg_mouvement_valeur
  BEFORE INSERT ON public.mouvements_stock
  FOR EACH ROW EXECUTE FUNCTION public.valoriser_mouvement();
