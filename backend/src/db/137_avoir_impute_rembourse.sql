-- 137_avoir_impute_rembourse.sql
--
-- Lot 05-B : rembourser ce qui est payé, déduire ce qui est dû (fiche 05 :
-- D1, D5, D7).
--
-- 1. `factures_avoir.montant_impute` (déduit de factures) et
--    `montant_rembourse` (rendu en argent) : reste = total − imputé −
--    remboursé, jamais négatif (CHECK `factures_avoir_montants_utilises`).
--    Reprise : un avoir « utilisé » d'avant le lot l'est à 100 % — remboursé
--    s'il a sa ligne de remboursement au compte client, sinon imputé (le reste
--    éventuel d'une ancienne imputation vit dans l'acompte né de l'avoir,
--    lot 04-A, et continue de compter là).
-- 2. `paiements.avoir_id`, mode et origine « avoir » : l'imputation d'un avoir
--    est un paiement de la facture sans argent, lié à son avoir (clé étrangère
--    RESTRICT), sans caisse. CHECK `chk_paiement_avoir` : origine « avoir » ⇔
--    avoir_id renseigné ⇔ mode « avoir ». Les anciennes imputations
--    (application d'un acompte né d'un avoir, mode « virement ») ne sont pas
--    réécrites : toute mise à jour d'un paiement recalcule sa facture depuis
--    la somme de ses paiements (trigger `trg_after_payment_insert`), ce qui
--    casserait les factures réglées par report.
-- 3. `argent_recu_facture(facture)` : seule définition de l'argent reçu pour
--    une vente = payé − imputations d'avoir (nouvelles, et anciennes par
--    l'acompte né de l'avoir) − applications d'acomptes nés d'une
--    compensation. Un avoir ne rembourse jamais plus que ce que sa facture
--    d'origine a reçu, moins ce que les avoirs de cette facture ont déjà rendu.
-- 4. `soldes_clients` : avoirs à utiliser = Σ reste des avoirs validés ou
--    utilisés (avant : Σ total des avoirs validés). Aucun solde ne bouge à la
--    migration : un avoir validé a son reste entier, un avoir utilisé n'a plus
--    de reste.
-- 5. `mouvements_client` : l'imputation d'un avoir est une mention (comme
--    avant, par l'acompte né de l'avoir, pour les anciennes) ; le
--    remboursement d'un avoir encore validé (remboursement partiel) est un
--    débit.
-- NOTICE : avoirs repris, factures dont les avoirs ont été remboursés au-delà
-- de l'argent reçu (avant le lot, D1 : à vérifier), soldes changés (aucun
-- attendu). Rejouable : rien ne change à la seconde passe.

-- Les soldes d'avant (rejouable dans une même transaction ; sans « DROP … IF
-- EXISTS », qui imprime un NOTICE sans intérêt à la mise à jour).
DO $$
BEGIN
  IF to_regclass('pg_temp.soldes_avant_137') IS NOT NULL THEN
    DROP TABLE pg_temp.soldes_avant_137;
  END IF;
END $$;
CREATE TEMP TABLE soldes_avant_137 AS
  SELECT t.id, public.calculer_solde_client(t.id) AS avant FROM public.tiers t;

-- 1. Ce que l'avoir a déduit et rendu.
ALTER TABLE public.factures_avoir ADD COLUMN IF NOT EXISTS montant_impute numeric(15,2) DEFAULT 0 NOT NULL;
ALTER TABLE public.factures_avoir ADD COLUMN IF NOT EXISTS montant_rembourse numeric(15,2) DEFAULT 0 NOT NULL;

COMMENT ON COLUMN public.factures_avoir.montant_impute IS
  'Lot 05-B : part de l''avoir déduite de factures (paiements d''origine « avoir », avoir_id = cet avoir). Reste = total − imputé − remboursé.';
COMMENT ON COLUMN public.factures_avoir.montant_rembourse IS
  'Lot 05-B : part de l''avoir rendue en argent au client (une ligne REMB-<numéro> au compte client par remboursement, journal d''audit « rembourser »).';

-- Reprise : un avoir « utilisé » d'avant le lot l'est à 100 %.
WITH reprise AS (
  SELECT fa.id,
         EXISTS (SELECT 1 FROM public.compte_client_lignes l
                  WHERE l.document_id = fa.id AND l.type_operation = 'ajustement'
                    AND l.document_numero = left('REMB-' || fa.numero_avoir, 100)) AS rembourse
    FROM public.factures_avoir fa
   WHERE fa.statut = 'utilise'
     AND fa.montant_impute = 0 AND fa.montant_rembourse = 0
)
UPDATE public.factures_avoir fa
   SET montant_rembourse = CASE WHEN r.rembourse THEN fa.total ELSE 0 END,
       montant_impute = CASE WHEN r.rembourse THEN 0 ELSE fa.total END
  FROM reprise r
 WHERE fa.id = r.id;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'factures_avoir_montants_utilises') THEN
    ALTER TABLE ONLY public.factures_avoir
      ADD CONSTRAINT factures_avoir_montants_utilises CHECK (
        montant_impute >= 0 AND montant_rembourse >= 0 AND montant_impute + montant_rembourse <= total
      );
  END IF;
END $$;

-- 2. L'imputation d'un avoir : un paiement sans argent, lié à son avoir.
ALTER TABLE public.paiements ADD COLUMN IF NOT EXISTS avoir_id integer;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'paiements_avoir_id_fkey') THEN
    ALTER TABLE ONLY public.paiements
      ADD CONSTRAINT paiements_avoir_id_fkey FOREIGN KEY (avoir_id) REFERENCES public.factures_avoir(id) ON DELETE RESTRICT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_paiements_avoir ON public.paiements USING btree (avoir_id) WHERE (avoir_id IS NOT NULL);

COMMENT ON COLUMN public.paiements.avoir_id IS
  'Lot 05-B : avoir déduit de la facture (origine et mode « avoir ») — pas un encaissement : ni caisse, ni reçu, ni statistiques d''encaissement.';

-- Les listes fermées du mode et de l'origine gagnent « avoir ». Une base bâtie
-- sur un instantané d'avant la chaîne peut porter ces contraintes sous un autre
-- nom : on retire toute liste fermée sur ces colonnes, puis on pose la nôtre.
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'public.paiements'::regclass AND contype = 'c'
              AND conname <> 'chk_paiement_avoir'
              AND (pg_get_constraintdef(oid) LIKE '%(methode_paiement)::text = ANY%'
                   OR pg_get_constraintdef(oid) LIKE '%(source)::text = ANY%')
  LOOP
    EXECUTE format('ALTER TABLE public.paiements DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE public.paiements ADD CONSTRAINT paiements_methode_paiement_check CHECK (((methode_paiement)::text = ANY (ARRAY[('espece'::character varying)::text, ('carte'::character varying)::text, ('cheque'::character varying)::text, ('virement'::character varying)::text, ('mobile_money'::character varying)::text, ('orange_money'::character varying)::text, ('mtn_money'::character varying)::text, ('wave'::character varying)::text, ('avoir'::character varying)::text])));

ALTER TABLE public.paiements ADD CONSTRAINT chk_paiement_source CHECK (((source)::text = ANY (ARRAY[('direct'::character varying)::text, ('acompte_application'::character varying)::text, ('reversal'::character varying)::text, ('avoir'::character varying)::text])));

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_paiement_avoir') THEN
    ALTER TABLE ONLY public.paiements
      ADD CONSTRAINT chk_paiement_avoir CHECK (
        (((source)::text = 'avoir') = (avoir_id IS NOT NULL))
        AND (((methode_paiement)::text = 'avoir') = ((source)::text = 'avoir'))
        AND (((source)::text <> 'avoir') OR (session_caisse_id IS NULL AND mouvement_caisse_id IS NULL))
      );
  END IF;
END $$;

-- 3. L'argent reçu pour une vente.
CREATE OR REPLACE FUNCTION public.argent_recu_facture(p_facture_id integer) RETURNS numeric
    LANGUAGE sql STABLE
    AS $$
  SELECT GREATEST(0,
           COALESCE(f.montant_paye, 0)
         - COALESCE((SELECT sum(p.montant) FROM public.paiements p
                      WHERE p.facture_id = f.id AND p.avoir_id IS NOT NULL), 0)
         - COALESCE((SELECT sum(p.montant) FROM public.paiements p
                       JOIN public.acompte_applications aa ON aa.paiement_id = p.id
                       JOIN public.acomptes_clients a ON a.id = aa.acompte_id
                      WHERE p.facture_id = f.id
                        AND (a.avoir_id IS NOT NULL OR a.methode_paiement = 'compensation')), 0)
         )::numeric(15,2)
    FROM public.factures f
   WHERE f.id = p_facture_id
$$;

COMMENT ON FUNCTION public.argent_recu_facture(integer) IS
  'Lot 05-B : argent reçu pour une vente = payé − imputations d''avoir (nouvelles et anciennes) − applications d''acomptes nés d''une compensation. Borne des remboursements d''avoir (CreditNoteService.rembourser, verifier-base.mjs).';

-- 4. Le solde : avoirs à utiliser = leur reste.
CREATE OR REPLACE VIEW public.soldes_clients AS
 SELECT t.id AS tiers_id,
    (COALESCE(f.du, (0)::numeric))::numeric(15,2) AS factures_dues,
    (COALESCE(a.reste, (0)::numeric))::numeric(15,2) AS acomptes_disponibles,
    (COALESCE(v.credit, (0)::numeric))::numeric(15,2) AS avoirs_disponibles,
    (((COALESCE(f.du, (0)::numeric) - COALESCE(a.reste, (0)::numeric)) - COALESCE(v.credit, (0)::numeric)))::numeric(15,2) AS solde
   FROM (((public.tiers t
     LEFT JOIN ( SELECT factures.tiers_id,
            sum(factures.remaining_due) AS du
           FROM public.factures
          WHERE (((factures.statut)::text <> 'annulee'::text) AND (factures.deleted_at IS NULL))
          GROUP BY factures.tiers_id) f ON ((f.tiers_id = t.id)))
     LEFT JOIN ( SELECT acomptes_clients.tiers_id,
            sum(acomptes_clients.montant_restant) AS reste
           FROM public.acomptes_clients
          WHERE (((acomptes_clients.statut)::text <> 'rembourse'::text) AND (acomptes_clients.deleted_at IS NULL))
          GROUP BY acomptes_clients.tiers_id) a ON ((a.tiers_id = t.id)))
     LEFT JOIN ( SELECT factures_avoir.tiers_id,
            sum(((factures_avoir.total - factures_avoir.montant_impute) - factures_avoir.montant_rembourse)) AS credit
           FROM public.factures_avoir
          WHERE (((factures_avoir.statut)::text = ANY (ARRAY[('valide'::character varying)::text, ('utilise'::character varying)::text])) AND (factures_avoir.deleted_at IS NULL))
          GROUP BY factures_avoir.tiers_id) v ON ((v.tiers_id = t.id)));

COMMENT ON VIEW public.soldes_clients IS
  'Lot 04-A, 05-B : seule définition du solde client = reste dû des factures non annulées − reste des acomptes − reste des avoirs validés (positif : le client doit). Liste et fiche des contacts, crédit, Relances, accueil, verifier-base.mjs.';

-- 5. Les mouvements du compte client.
CREATE OR REPLACE FUNCTION public.mouvements_client(p_tiers_id integer)
 RETURNS TABLE(date timestamp without time zone, type text, reference text, libelle text, debit numeric, credit numeric, montant_mention numeric, document_id integer, facture_id integer, ordre integer, ligne_id integer)
    LANGUAGE sql STABLE
    AS $$
  -- Factures non annulées : débit.
  SELECT f.date_facture::timestamp, 'facture_client'::text, f.numero_facture::text,
         ('Facture ' || f.numero_facture)::text,
         f.total::numeric, 0::numeric, NULL::numeric, f.id, f.id, 1, f.id
    FROM public.factures f
   WHERE f.tiers_id = p_tiers_id AND f.statut <> 'annulee' AND f.deleted_at IS NULL
  UNION ALL
  -- Paiements reçus, facture annulée comprise (l'argent reste au client).
  -- L'application d'un acompte ou l'imputation d'un avoir n'est qu'une mention.
  SELECT p.date_paiement::timestamp, 'paiement_client', COALESCE(p.reference, 'PAY-' || p.id)::text,
         ('Paiement sur ' || f.numero_facture || CASE WHEN f.statut = 'annulee' THEN ' (facture annulée)' ELSE '' END)::text,
         0, p.montant, NULL, p.id, f.id, 2, p.id
    FROM public.paiements p
    JOIN public.factures f ON f.id = p.facture_id
   WHERE f.tiers_id = p_tiers_id AND f.deleted_at IS NULL
     AND p.source <> 'acompte_application' AND p.avoir_id IS NULL
  UNION ALL
  -- Acomptes reçus et compensations : crédit. L'acompte né d'un avoir n'est
  -- que le reste de l'avoir : c'est l'avoir qui porte le crédit.
  SELECT a.date_acompte::timestamp,
         CASE WHEN a.methode_paiement = 'compensation' THEN 'compensation_client' ELSE 'acompte_client' END,
         COALESCE(a.reference_number, 'ACO-' || a.id)::text,
         CASE WHEN a.methode_paiement = 'compensation' THEN 'Compensation' ELSE 'Acompte n° ' || a.id END,
         0, a.montant, NULL, a.id, NULL::integer, 3, a.id
    FROM public.acomptes_clients a
   WHERE a.tiers_id = p_tiers_id AND a.deleted_at IS NULL AND a.avoir_id IS NULL
  UNION ALL
  -- Avoirs validés ou utilisés : crédit (imputation et remboursement suivent).
  SELECT fa.date_avoir::timestamp, 'avoir_client', fa.numero_avoir::text, ('Avoir ' || fa.numero_avoir)::text,
         0, fa.total, NULL, fa.id, fa.facture_origine_id, 4, fa.id
    FROM public.factures_avoir fa
   WHERE fa.tiers_id = p_tiers_id AND fa.statut IN ('valide', 'utilise') AND fa.deleted_at IS NULL
  UNION ALL
  -- Application d'un acompte, ancienne imputation d'un avoir (par l'acompte né
  -- de l'avoir) : mention.
  SELECT aa.date_application::timestamp, 'application_client',
         COALESCE(fa.numero_avoir, 'ACO-' || a.id)::text,
         CASE WHEN fa.id IS NOT NULL THEN 'Avoir ' || fa.numero_avoir || ' imputé sur ' || f.numero_facture
              ELSE 'Acompte n° ' || a.id || ' appliqué sur ' || f.numero_facture END,
         0, 0, aa.montant, f.id, f.id, 5, aa.id
    FROM public.acompte_applications aa
    JOIN public.acomptes_clients a ON a.id = aa.acompte_id
    JOIN public.factures f ON f.id = aa.facture_id
    LEFT JOIN public.factures_avoir fa ON fa.id = a.avoir_id
   WHERE a.tiers_id = p_tiers_id AND a.deleted_at IS NULL AND f.deleted_at IS NULL
  UNION ALL
  -- Lot 05-B : imputation d'un avoir (paiement d'origine « avoir ») : mention.
  SELECT p.date_paiement::timestamp, 'application_client', fa.numero_avoir::text,
         ('Avoir ' || fa.numero_avoir || ' déduit de ' || f.numero_facture)::text,
         0, 0, p.montant, f.id, f.id, 5, p.id
    FROM public.paiements p
    JOIN public.factures f ON f.id = p.facture_id
    JOIN public.factures_avoir fa ON fa.id = p.avoir_id
   WHERE f.tiers_id = p_tiers_id AND f.deleted_at IS NULL
  UNION ALL
  -- Remboursement d'un acompte : débit, un par remboursement (ligne de compte).
  SELECT l.date_operation::timestamp, 'remboursement_acompte', l.document_numero::text,
         ('Remboursement de l''acompte n° ' || a.id)::text,
         l.montant_debit, 0, NULL, a.id, NULL, 6, l.id
    FROM public.compte_client_lignes l
    JOIN public.acomptes_clients a ON a.id = l.document_id AND l.document_numero = 'REMB-ACO-' || a.id
   WHERE a.tiers_id = p_tiers_id AND a.deleted_at IS NULL
     AND l.tiers_id = p_tiers_id AND l.type_operation = 'ajustement'
  UNION ALL
  -- Remboursé sans ligne de compte (remboursements anciens) : le reste, à la
  -- date du premier remboursement.
  SELECT COALESCE(a.date_remboursement, a.updated_at, a.date_acompte)::timestamp, 'remboursement_acompte',
         ('REMB-ACO-' || a.id)::text, ('Remboursement de l''acompte n° ' || a.id)::text,
         a.montant_rembourse - COALESCE(r.somme, 0), 0, NULL, a.id, NULL, 6, a.id
    FROM public.acomptes_clients a
    LEFT JOIN LATERAL (SELECT sum(l.montant_debit) AS somme
                         FROM public.compte_client_lignes l
                        WHERE l.tiers_id = a.tiers_id AND l.type_operation = 'ajustement'
                          AND l.document_id = a.id AND l.document_numero = 'REMB-ACO-' || a.id) r ON true
   WHERE a.tiers_id = p_tiers_id AND a.deleted_at IS NULL
     AND a.montant_rembourse > COALESCE(r.somme, 0)
  UNION ALL
  -- Remboursement d'un avoir : débit, un par remboursement (lot 05-B : un
  -- avoir remboursé en partie reste validé).
  SELECT l.date_operation::timestamp, 'remboursement_avoir', l.document_numero::text,
         ('Remboursement de l''avoir ' || fa.numero_avoir)::text,
         l.montant_debit, 0, NULL, fa.id, NULL, 6, l.id
    FROM public.compte_client_lignes l
    JOIN public.factures_avoir fa ON fa.id = l.document_id AND l.document_numero = left('REMB-' || fa.numero_avoir, 100)
   WHERE fa.tiers_id = p_tiers_id AND fa.statut IN ('valide', 'utilise') AND fa.deleted_at IS NULL
     AND l.tiers_id = p_tiers_id AND l.type_operation = 'ajustement'
$$;

COMMENT ON FUNCTION public.mouvements_client(integer) IS
  'Lot 04-A, 05-B : mouvements du compte client (relevé écran et PDF, contrôle de verifier-base.mjs). Σ (debit − credit) = solde de soldes_clients quand les restes suivent les mouvements ; application d''acompte et imputation d''avoir en mention (montant_mention). Trier par date, ordre, ligne_id.';

-- NOTICE.
DO $$
DECLARE
  d record;
  v_n integer;
  v_liste text;
BEGIN
  SELECT count(*) FILTER (WHERE statut = 'utilise' AND montant_rembourse > 0) AS rembourses,
         count(*) FILTER (WHERE statut = 'utilise' AND montant_impute > 0) AS imputes,
         count(*) FILTER (WHERE statut = 'valide') AS a_utiliser,
         COALESCE(sum(total - montant_impute - montant_rembourse) FILTER (WHERE statut IN ('valide', 'utilise')), 0) AS reste
    INTO d
    FROM public.factures_avoir
   WHERE deleted_at IS NULL;
  RAISE NOTICE '137 : avoirs utilisés repris à 100 %% : % remboursé(s), % imputé(s) ; % avoir(s) à utiliser pour % F',
    d.rembourses, d.imputes, d.a_utiliser, replace(to_char(round(d.reste), 'FM999,999,999,990'), ',', ' ');

  -- D1 avant le lot : des avoirs remboursés au-delà de l'argent reçu pour leur vente.
  SELECT count(*),
         string_agg(x.numero_facture || ' : ' || x.rembourse || ' F remboursés, ' || x.recu || ' F reçus', ', ' ORDER BY x.id DESC) FILTER (WHERE x.rang <= 10)
    INTO v_n, v_liste
    FROM (SELECT f.id, f.numero_facture,
                 replace(to_char(round(s.rembourse), 'FM999,999,999,990'), ',', ' ') AS rembourse,
                 replace(to_char(round(public.argent_recu_facture(f.id)), 'FM999,999,999,990'), ',', ' ') AS recu,
                 row_number() OVER (ORDER BY f.id DESC) AS rang
            FROM public.factures f
            JOIN (SELECT fa.facture_origine_id, sum(fa.montant_rembourse) AS rembourse
                    FROM public.factures_avoir fa
                   WHERE fa.deleted_at IS NULL AND fa.statut IN ('valide', 'utilise') AND fa.montant_rembourse > 0
                   GROUP BY fa.facture_origine_id) s ON s.facture_origine_id = f.id
           WHERE s.rembourse > public.argent_recu_facture(f.id) + 0.5) x;
  IF v_n > 0 THEN
    RAISE NOTICE '137 : % facture(s) dont les avoirs ont été remboursés au-delà de l''argent reçu (avant le lot 05-B) : % — à vérifier, rien n''est modifié',
      v_n, v_liste || CASE WHEN v_n > 10 THEN ', …' ELSE '' END;
  END IF;

  -- Aucun solde ne doit bouger.
  SELECT count(*),
         string_agg(x.qui || ' : ' || x.avant || ' F → ' || x.apres || ' F', ', ' ORDER BY x.id) FILTER (WHERE x.rang <= 10)
    INTO v_n, v_liste
    FROM (SELECT t.id,
                 COALESCE(t.code, 'n° ' || t.id) AS qui,
                 replace(to_char(round(b.avant), 'FM999,999,999,990'), ',', ' ') AS avant,
                 replace(to_char(round(s.solde), 'FM999,999,999,990'), ',', ' ') AS apres,
                 row_number() OVER (ORDER BY t.id) AS rang
            FROM pg_temp.soldes_avant_137 b
            JOIN public.tiers t ON t.id = b.id
            JOIN public.soldes_clients s ON s.tiers_id = b.id
           WHERE abs(s.solde - b.avant) >= 0.01) x;
  IF v_n > 0 THEN
    RAISE NOTICE '137 : % client(s) changent de solde (inattendu : un avoir utilisé avait un reste) : %',
      v_n, v_liste || CASE WHEN v_n > 10 THEN ', …' ELSE '' END;
  END IF;
END $$;

DROP TABLE pg_temp.soldes_avant_137;
