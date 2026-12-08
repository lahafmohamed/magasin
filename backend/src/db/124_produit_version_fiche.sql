-- Lot 10-B — `produits.updated_at` date la fiche, plus chaque vente.
--
-- La fiche produit s'enregistre avec `If-Match: <updated_at>` lu à son
-- ouverture : si quelqu'un a changé la fiche entre-temps, 409 au lieu
-- d'écraser. Mais le trigger générique bumpait `updated_at` à chaque UPDATE
-- de la ligne, y compris ceux des triggers de stock (une vente recalcule
-- `produits.stock`) et de coût (une réception recopie le CMP dans
-- `prix_achat`) : une fiche ouverte dans une boutique qui vend aurait été
-- refusée à chaque vente.
--
-- Ici, une mise à jour faite par un trigger (profondeur ≥ 2 : synchro du
-- stock, du coût) garde la date ; une mise à jour de la fiche (API, script)
-- la renouvelle.

CREATE OR REPLACE FUNCTION public.produits_maj_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    NEW.updated_at := OLD.updated_at;
  ELSE
    NEW.updated_at := CURRENT_TIMESTAMP;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS update_produits_updated_at ON public.produits;
CREATE TRIGGER update_produits_updated_at
  BEFORE UPDATE ON public.produits
  FOR EACH ROW EXECUTE FUNCTION public.produits_maj_updated_at();
