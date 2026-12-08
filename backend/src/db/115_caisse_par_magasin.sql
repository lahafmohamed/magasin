-- 115 — Un emplacement « magasin » a toujours sa caisse (lot 08-G).
--
-- La caisse d'une boutique est une ligne de `magasins` (sessions_caisse,
-- mouvements, paiements en espèces y sont rattachés). Rien ne la créait : un
-- client neuf (ci-db-setup.mjs, provisionnement) ou une boutique ajoutée par
-- l'écran Emplacements n'avait pas de caisse, donc aucune vente en espèces
-- possible. `044` en avait même créé pour des dépôts.
--
-- Désormais `stock_locations` pilote `magasins` :
--   - emplacement « magasin » actif  → sa caisse existe et suit nom/adresse ;
--   - emplacement « dépôt » ou inactif → sa caisse est désactivée, refusé
--     tant qu'une session de caisse y est ouverte ;
--   - code déjà pris par une autre caisse → `MAG-<id de l'emplacement>`.
--
-- Base neuve : ci-baseline.sql porte le même bloc (en fin de fichier).

-- 1. Une seule caisse par emplacement. Les doublons ne sont pas supprimés
--    (des paiements peuvent y renvoyer) : ils sont détachés et désactivés. On
--    garde celle qui a une session ouverte, sinon le plus de sessions, sinon
--    la plus ancienne.
WITH classement AS (
  SELECT m.id,
         row_number() OVER (
           PARTITION BY m.location_id
           ORDER BY (SELECT count(*) FROM sessions_caisse s WHERE s.magasin_id = m.id AND s.statut = 'ouverte') DESC,
                    (SELECT count(*) FROM sessions_caisse s WHERE s.magasin_id = m.id) DESC,
                    m.id
         ) AS rang
  FROM magasins m
  WHERE m.location_id IS NOT NULL
)
UPDATE magasins m
   SET location_id = NULL, actif = false
  FROM classement c
 WHERE c.id = m.id AND c.rang > 1;

CREATE UNIQUE INDEX IF NOT EXISTS magasins_location_id_key ON magasins (location_id);

-- 2. Synchronisation emplacement → caisse.
CREATE OR REPLACE FUNCTION sync_magasin_caisse() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_magasin magasins%ROWTYPE;
  v_code    varchar(20);
BEGIN
  SELECT * INTO v_magasin FROM magasins WHERE location_id = NEW.id;

  IF NEW.location_type = 'magasin' AND COALESCE(NEW.actif, true) THEN
    IF v_magasin.id IS NULL THEN
      v_code := NEW.code;
      IF EXISTS (SELECT 1 FROM magasins WHERE code = v_code) THEN
        v_code := 'MAG-' || NEW.id;
      END IF;
      INSERT INTO magasins (location_id, code, nom, adresse, actif)
      VALUES (NEW.id, v_code, NEW.nom, NEW.adresse, true);
    ELSE
      UPDATE magasins
         SET nom = NEW.nom,
             adresse = NEW.adresse,
             actif = true,
             code = CASE
                      WHEN NEW.code IS DISTINCT FROM code
                       AND NOT EXISTS (SELECT 1 FROM magasins o WHERE o.code = NEW.code AND o.id <> v_magasin.id)
                      THEN NEW.code ELSE code END
       WHERE id = v_magasin.id;
    END IF;
  ELSIF v_magasin.id IS NOT NULL AND v_magasin.actif THEN
    IF EXISTS (SELECT 1 FROM sessions_caisse WHERE magasin_id = v_magasin.id AND statut = 'ouverte') THEN
      RAISE EXCEPTION 'La caisse de « % » est ouverte : clôturez-la avant de passer cet emplacement en dépôt ou de le désactiver.', NEW.nom
        USING ERRCODE = 'P0001';
    END IF;
    UPDATE magasins SET actif = false WHERE id = v_magasin.id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_magasin_caisse ON stock_locations;
CREATE TRIGGER trg_sync_magasin_caisse
  AFTER INSERT OR UPDATE OF code, nom, adresse, actif, location_type ON stock_locations
  FOR EACH ROW EXECUTE FUNCTION sync_magasin_caisse();

-- 3. Rattrapage : une caisse pour chaque boutique qui n'en a pas…
INSERT INTO magasins (location_id, code, nom, adresse, actif)
SELECT sl.id,
       CASE WHEN EXISTS (SELECT 1 FROM magasins m WHERE m.code = sl.code) THEN 'MAG-' || sl.id ELSE sl.code END,
       sl.nom, sl.adresse, true
  FROM stock_locations sl
 WHERE sl.location_type = 'magasin' AND COALESCE(sl.actif, true)
   AND NOT EXISTS (SELECT 1 FROM magasins m WHERE m.location_id = sl.id);

-- … et les caisses de dépôt ou d'emplacement inactif désactivées, sauf
-- session ouverte (la clôturer d'abord ; elle reste visible jusque-là).
UPDATE magasins m
   SET actif = false
  FROM stock_locations sl
 WHERE sl.id = m.location_id
   AND m.actif
   AND (sl.location_type <> 'magasin' OR NOT COALESCE(sl.actif, true))
   AND NOT EXISTS (SELECT 1 FROM sessions_caisse s WHERE s.magasin_id = m.id AND s.statut = 'ouverte');
