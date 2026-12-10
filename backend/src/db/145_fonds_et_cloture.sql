-- 145 · Lots 08-B et 08-C (étape 1) : le tiroir du soir et celui du matin se
-- parlent, une sortie ne dépasse pas le tiroir, une clôture n'entre qu'une fois.
--
-- 1. Sessions chaînées (08-B) : la session garde celle qui la précède
--    (`session_precedente_id`), ce que le caissier a laissé dans le tiroir à la
--    clôture (`fond_laisse`) et ce qu'il a remis, à qui (`montant_remis`,
--    `remis_a`) ; à l'ouverture, l'écart avec le fonds laissé la veille et son
--    motif (`ecart_ouverture`, `motif_ecart_ouverture`). Compté = laissé +
--    remis, contrôlé par la base. Les sessions d'avant le lot gardent ces
--    colonnes vides : leur fonds laissé est lu comme tout le compté.
-- 2. Clé de clôture (08-C/1) : une clôture renvoyée après une coupure rend la
--    même clôture au lieu de « session déjà clôturée » (index unique partiel).
-- 3. Plafond d'une sortie d'argent sans accord du gérant (question 16 :
--    25 000 F), réglable par l'admin.
-- Base neuve : colonnes, contraintes et index aussi dans ci-baseline.sql.

ALTER TABLE sessions_caisse
  ADD COLUMN IF NOT EXISTS session_precedente_id integer,
  ADD COLUMN IF NOT EXISTS fond_laisse numeric(15,2),
  ADD COLUMN IF NOT EXISTS montant_remis numeric(15,2),
  ADD COLUMN IF NOT EXISTS remis_a varchar(150),
  ADD COLUMN IF NOT EXISTS ecart_ouverture numeric(15,2),
  ADD COLUMN IF NOT EXISTS motif_ecart_ouverture text,
  ADD COLUMN IF NOT EXISTS cloture_cle varchar(80);

ALTER TABLE sessions_caisse DROP CONSTRAINT IF EXISTS sessions_caisse_session_precedente_id_fkey;
ALTER TABLE sessions_caisse
  ADD CONSTRAINT sessions_caisse_session_precedente_id_fkey
  FOREIGN KEY (session_precedente_id) REFERENCES sessions_caisse(id) ON DELETE SET NULL;

ALTER TABLE sessions_caisse DROP CONSTRAINT IF EXISTS sessions_caisse_fond_laisse_check;
ALTER TABLE sessions_caisse
  ADD CONSTRAINT sessions_caisse_fond_laisse_check CHECK (
    fond_laisse IS NULL
    OR (fond_laisse >= 0
        AND montant_remis IS NOT NULL
        AND montant_remis >= 0
        AND fond_final_compte = fond_laisse + montant_remis)
  );

CREATE UNIQUE INDEX IF NOT EXISTS uq_sessions_caisse_cloture_cle
  ON sessions_caisse (cloture_cle) WHERE cloture_cle IS NOT NULL;

ALTER TABLE company_settings
  ADD COLUMN IF NOT EXISTS plafond_sortie_caisse numeric(15,2) DEFAULT 25000 NOT NULL;

ALTER TABLE company_settings DROP CONSTRAINT IF EXISTS company_settings_plafond_sortie_caisse_check;
ALTER TABLE company_settings
  ADD CONSTRAINT company_settings_plafond_sortie_caisse_check CHECK (plafond_sortie_caisse >= 0);
