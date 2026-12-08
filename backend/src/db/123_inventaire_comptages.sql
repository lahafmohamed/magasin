-- ============================================================
-- 123_inventaire_comptages.sql — lot 12-C (et clé de scan du lot 29-B)
--
-- Compter à plusieurs sans s'écraser. Jusqu'ici `inventaire_lignes` ne
-- gardait qu'une quantité : la saisie du gérant (3, réserve) remplaçait celle
-- du vendeur (5, rayon), et un scan renvoyé par le navigateur après une
-- coupure était compté deux fois.
--
-- Chaque geste de comptage devient une ligne de `inventaire_comptages` :
--   - `mode = 'fixer'`   : la saisie d'un compteur (remplace SA saisie
--                          précédente, pas celle des autres) ;
--   - `mode = 'ajouter'` : un passage du lecteur (+1) ou un ajout.
-- `inventaire_lignes.quantite_comptee` = somme, par compteur, de sa dernière
-- saisie et des ajouts qui la suivent. Recalculée dans la transaction du
-- comptage (InventaireService).
--
-- `cle_client` : clé du geste, unique. Le même scan renvoyé (coupure, renvoi
-- automatique du navigateur) retrouve son comptage et n'ajoute rien.
--
-- Reprise : chaque ligne déjà comptée devient la saisie de son dernier
-- compteur connu. Rejouable.
-- ============================================================

CREATE TABLE IF NOT EXISTS inventaire_comptages (
  id              SERIAL PRIMARY KEY,
  ligne_id        INTEGER NOT NULL REFERENCES inventaire_lignes(id) ON DELETE CASCADE,
  utilisateur_id  INTEGER REFERENCES utilisateurs(id) ON DELETE SET NULL,
  quantite        INTEGER NOT NULL,
  -- TEXT et non VARCHAR : la contrainte se relit à l'identique depuis un dump.
  mode            TEXT NOT NULL,
  cle_client      VARCHAR(80),
  cree_le         TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT inventaire_comptages_mode_check CHECK (mode IN ('fixer', 'ajouter')),
  CONSTRAINT inventaire_comptages_quantite_check CHECK (quantite >= 0 AND (mode = 'fixer' OR quantite > 0))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_inventaire_comptages_cle
  ON inventaire_comptages (cle_client) WHERE cle_client IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inventaire_comptages_ligne
  ON inventaire_comptages (ligne_id, utilisateur_id, id);

COMMENT ON TABLE inventaire_comptages IS
  'Gestes de comptage d''inventaire (lot 12-C) : par compteur, dernière saisie + ajouts suivants ; clé unique contre le double scan.';

INSERT INTO inventaire_comptages (ligne_id, utilisateur_id, quantite, mode, cree_le)
SELECT l.id, l.compte_par, l.quantite_comptee, 'fixer', COALESCE(l.compte_le, CURRENT_TIMESTAMP)
FROM inventaire_lignes l
WHERE l.quantite_comptee IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM inventaire_comptages c WHERE c.ligne_id = l.id);
