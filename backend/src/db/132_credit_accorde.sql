-- 132_credit_accorde.sql
--
-- Lot 06-A : le crédit se donne, il ne se prend pas.
--
-- Jusqu'ici `tiers.credit_max <= 0` voulait dire « aucune limite » : le
-- Client comptoir, tout client créé par le caissier ou le vendeur (forcé à 0)
-- et tout client neuf (0 par défaut) achetaient à crédit sans fin (fiche 06,
-- D1 : FAC-2026-00209 de 1 550 000 F acceptée, caissier seul ; D2 : factures
-- impayées du Client comptoir).
--
-- Nouveau sens, lu par `CreditService.assertWithinCreditLimit` :
--   NULL = sans limite : un choix explicite du gérant ;
--   0    = pas de crédit : le défaut, toute vente impayée est refusée ;
--   > 0  = plafond en FCFA.
-- Le client comptoir (code `PASS`) n'achète jamais à crédit, quel que soit son
-- plafond.
--
-- Données : 0 reste 0 (pas encore d'utilisateur réel). Un client à 0 perd donc
-- le crédit illimité que personne ne lui avait donné : deploy/README le dit et
-- `scripts/verifier-base.mjs` liste les clients qui doivent de l'argent sans
-- crédit accordé. Un NULL hérité n'a jamais été un choix du gérant (l'écran et
-- l'API n'écrivaient que des nombres) : il devient 0, comme un plafond négatif.
--
-- Blocage (D5 : impossible de couper le crédit d'un client) : `credit_bloque`
-- refuse toute vente à crédit, plafond libre ou non. Le motif est obligatoire,
-- la date est posée par le serveur ; débloquer efface les deux (le journal
-- d'audit garde l'histoire). Réservé au gérant et à l'admin (PUT /tiers/:id).

UPDATE tiers SET credit_max = 0 WHERE credit_max IS NULL OR credit_max < 0;

ALTER TABLE tiers
  ADD COLUMN IF NOT EXISTS credit_bloque boolean DEFAULT false NOT NULL,
  ADD COLUMN IF NOT EXISTS credit_bloque_motif text,
  ADD COLUMN IF NOT EXISTS credit_bloque_le timestamp without time zone;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tiers_credit_max_positif' AND conrelid = 'public.tiers'::regclass
  ) THEN
    ALTER TABLE tiers
      ADD CONSTRAINT tiers_credit_max_positif CHECK (credit_max IS NULL OR credit_max >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tiers_credit_bloque_motif' AND conrelid = 'public.tiers'::regclass
  ) THEN
    ALTER TABLE tiers
      ADD CONSTRAINT tiers_credit_bloque_motif CHECK (
        CASE
          WHEN credit_bloque THEN credit_bloque_motif IS NOT NULL
                              AND btrim(credit_bloque_motif) <> ''
                              AND credit_bloque_le IS NOT NULL
          ELSE credit_bloque_motif IS NULL AND credit_bloque_le IS NULL
        END
      );
  END IF;
END $$;

COMMENT ON COLUMN tiers.credit_max IS
  'Crédit accordé (lot 06-A) : NULL = sans limite (choix du gérant), 0 = pas de crédit (défaut), > 0 = plafond en FCFA. Le client comptoir (code PASS) n''achète jamais à crédit.';
COMMENT ON COLUMN tiers.credit_bloque IS
  'Crédit coupé par le gérant (lot 06-A) : toute vente à crédit est refusée, plafond libre ou non.';
