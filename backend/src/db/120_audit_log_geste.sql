-- 120 — Une ligne de journal dit le geste entier (lot 26-A1).
--
-- Une sortie de tiroir, un acompte, un plafond de crédit monté ou un contact
-- supprimé ne laissaient aucune ligne, ou une ligne sans pièce ni montant.
-- Les gestes d'argent s'écrivent désormais par AuditService.trace(), dans la
-- transaction du geste, avec :
--   document_numero  numéro imprimé de la pièce (ACO-12, FAC-2026-00203…)
--   montant          somme en jeu
--   motif            raison saisie, quand il y en a une
--   magasin_id       la boutique (magasins.id, sa caisse) ; sans clé
--                    étrangère, comme user_id (119) : le journal garde la
--                    valeur même si la boutique disparaît
--   source           ecran, api ou systeme ; NULL pour les lignes d'avant 120
--                    (origine inconnue : pas de valeur par défaut rétroactive)
-- Les deux index en double (idx_audit_date = idx_audit_log_created_at,
-- idx_audit_table = idx_audit_log_table_name) sont retirés.
-- Aucune ligne existante n'est modifiée (ajout de colonnes sans réécriture :
-- le trigger d'ajout seul de 119 n'est pas sollicité).
-- Base neuve : bloc aussi dans ci-baseline.sql.

ALTER TABLE public.audit_log
  ADD COLUMN IF NOT EXISTS document_numero varchar(50),
  ADD COLUMN IF NOT EXISTS montant numeric(15,2),
  ADD COLUMN IF NOT EXISTS motif text,
  ADD COLUMN IF NOT EXISTS magasin_id integer,
  ADD COLUMN IF NOT EXISTS source varchar(10);

ALTER TABLE public.audit_log ALTER COLUMN source SET DEFAULT 'ecran';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.audit_log'::regclass AND conname = 'audit_log_source_check'
  ) THEN
    ALTER TABLE public.audit_log
      ADD CONSTRAINT audit_log_source_check CHECK (source IN ('ecran', 'api', 'systeme'));
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_audit_log_document_numero
  ON public.audit_log (document_numero) WHERE document_numero IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_log_table_record
  ON public.audit_log (table_name, record_id);

DROP INDEX IF EXISTS public.idx_audit_date;
DROP INDEX IF EXISTS public.idx_audit_table;
