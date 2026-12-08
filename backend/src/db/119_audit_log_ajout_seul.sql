-- 119 — Le journal d'audit ne s'écrit qu'en ajout (lot 26-B).
--
-- Jusqu'ici, rien n'empêchait l'application, un employé ayant accès à la base
-- ou un script de modifier ou d'effacer une ligne du journal. Désormais :
--   * UPDATE et DELETE d'une ligne : refusés (trigger par ligne) ;
--   * TRUNCATE : refusé (trigger par instruction) ;
--   * plus de clé étrangère vers `utilisateurs` : elle était ON DELETE SET
--     NULL, donc supprimer un compte effaçait son nom de toutes ses lignes.
--     `user_id` garde le numéro du compte, même supprimé (l'application ne
--     supprime pas de compte : elle les désactive). Retrouvée par le catalogue,
--     pas par son nom : une base bâtie par l'ancienne chaîne peut la nommer
--     autrement.
--
-- Limite connue : le propriétaire de la table peut retirer ces triggers. Tant
-- que l'application se connecte avec le rôle propriétaire (lot 28-I), c'est
-- une garde contre l'erreur, pas contre la malveillance. Le REVOKE à PUBLIC
-- ci-dessous ne retire rien au propriétaire.
--
-- Une migration de rattrapage future qui doit corriger des lignes désactive
-- le trigger dans SA transaction, le réactive avant la fin, et le dit en tête
-- de fichier. seed-hitek-demo.mjs fait de même pour vider la démo.
--
-- Base neuve : bloc aussi dans ci-baseline.sql.

CREATE OR REPLACE FUNCTION public.audit_log_ajout_seul() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'Journal d''audit : ajout seul (% refusé)', TG_OP
    USING HINT = 'Une ligne du journal ne se modifie ni ne s''efface.';
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_log_ajout_seul ON public.audit_log;
CREATE TRIGGER trg_audit_log_ajout_seul
  BEFORE UPDATE OR DELETE ON public.audit_log
  FOR EACH ROW EXECUTE FUNCTION public.audit_log_ajout_seul();

DROP TRIGGER IF EXISTS trg_audit_log_ajout_seul_vidage ON public.audit_log;
CREATE TRIGGER trg_audit_log_ajout_seul_vidage
  BEFORE TRUNCATE ON public.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_log_ajout_seul();

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.audit_log'::regclass AND contype = 'f'
  LOOP
    EXECUTE format('ALTER TABLE public.audit_log DROP CONSTRAINT %I', c.conname);
  END LOOP;
END;
$$;

REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_log FROM PUBLIC;

COMMENT ON TABLE public.audit_log IS 'Journal d''audit en ajout seul (119) : UPDATE, DELETE et TRUNCATE refusés par trigger';
