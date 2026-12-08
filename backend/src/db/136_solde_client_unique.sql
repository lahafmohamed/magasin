-- 136_solde_client_unique.sql
--
-- Lot 04-A : un seul solde client, juste partout.
--
-- 1. `soldes_clients` (vue) : la seule définition du solde client.
--      solde = Σ reste dû des factures non annulées
--            − Σ reste des acomptes − Σ avoirs validés pas encore utilisés.
--    Positif : le client doit ; négatif : la boutique lui doit. Lue par la
--    liste et la fiche des contacts, le contrôle de crédit (encours net),
--    « Crédit clients » (Relances), l'accueil des rapports et
--    verifier-base.mjs. L'ancien calcul retirait un acompte ET les paiements
--    qui en sortent (T7 : 660 000 facturés, 500 000 versés dont un acompte de
--    200 000 → « −40 000 » au lieu de 160 000), retirait encore les avoirs déjà
--    utilisés et oubliait un acompte entamé ou remboursé en partie.
-- 2. `calculer_solde_client(tiers)` lit la vue (même signature, mêmes
--    appelants).
-- 3. `mouvements_client(tiers)` : les mouvements du compte client, seule
--    définition du relevé (écran et PDF) et du contrôle « le solde suit les
--    mouvements » : factures (débit) ; paiements reçus, acomptes, compensations
--    et avoirs (crédit) ; remboursements d'acompte et d'avoir (débit, un par
--    remboursement) ; l'application d'un acompte et l'imputation d'un avoir ne
--    sont que des mentions (`montant_mention`, ni débit ni crédit). Σ (débit −
--    crédit) = solde dès que les restes des factures et des acomptes suivent
--    leurs mouvements. Un écart vient le plus souvent d'un acompte d'avant
--    juillet 2026 compté sur une facture sans paiement : « Recalculer les
--    soldes » (POST /api/tiers/recompute-allocations) le range.
-- 4. `acomptes_clients.avoir_id` : l'acompte né de l'imputation d'un avoir
--    (« Issu de l'avoir … ») est rattaché à son avoir. Au relevé, c'est l'avoir
--    qui porte le crédit ; son acompte n'en est que le reste à utiliser. Repris
--    des notes pour les acomptes existants.
-- NOTICE : la dette clients nette et ce que la boutique doit à ses clients, les
-- clients dont le solde change (ancien calcul → nouveau) et ceux dont le solde
-- ne suit pas les mouvements. Idempotente : rejouée, aucun solde ne change.

-- 4. L'acompte né d'un avoir.
ALTER TABLE public.acomptes_clients ADD COLUMN IF NOT EXISTS avoir_id integer;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'acomptes_clients_avoir_id_fkey') THEN
    ALTER TABLE ONLY public.acomptes_clients
      ADD CONSTRAINT acomptes_clients_avoir_id_fkey FOREIGN KEY (avoir_id) REFERENCES public.factures_avoir(id) ON DELETE RESTRICT;
  END IF;
END $$;

UPDATE public.acomptes_clients a
   SET avoir_id = x.avoir_id
  FROM (SELECT DISTINCT ON (fa.id) fa.id AS avoir_id, ac.id AS acompte_id
          FROM public.factures_avoir fa
          JOIN public.acomptes_clients ac
            ON ac.tiers_id = fa.tiers_id
           AND ac.avoir_id IS NULL
           AND ac.notes = 'Issu de l''avoir ' || fa.numero_avoir
         WHERE NOT EXISTS (SELECT 1 FROM public.acomptes_clients d WHERE d.avoir_id = fa.id)
         ORDER BY fa.id, ac.id) x
 WHERE a.id = x.acompte_id;

CREATE UNIQUE INDEX IF NOT EXISTS ux_acomptes_clients_avoir ON public.acomptes_clients USING btree (avoir_id) WHERE (avoir_id IS NOT NULL);

COMMENT ON COLUMN public.acomptes_clients.avoir_id IS
  'Lot 04-A : avoir dont cet acompte est le reste après imputation (« Issu de l''avoir … »). Au relevé, l''avoir porte le crédit ; cet acompte n''en est que le reste à utiliser.';

-- Les soldes d'avant, pour dire qui change (table temporaire : rejouable dans
-- une même transaction).
-- (sans « DROP … IF EXISTS », qui imprime un NOTICE sans intérêt à la mise à jour)
DO $$
BEGIN
  IF to_regclass('pg_temp.soldes_avant_136') IS NOT NULL THEN
    DROP TABLE pg_temp.soldes_avant_136;
  END IF;
END $$;
CREATE TEMP TABLE soldes_avant_136 AS
  SELECT t.id, public.calculer_solde_client(t.id) AS avant FROM public.tiers t;

-- 1. Le solde.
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
            sum(factures_avoir.total) AS credit
           FROM public.factures_avoir
          WHERE (((factures_avoir.statut)::text = 'valide'::text) AND (factures_avoir.deleted_at IS NULL))
          GROUP BY factures_avoir.tiers_id) v ON ((v.tiers_id = t.id)));

COMMENT ON VIEW public.soldes_clients IS
  'Lot 04-A : seule définition du solde client = reste dû des factures non annulées − reste des acomptes − avoirs validés pas encore utilisés (positif : le client doit). Liste et fiche des contacts, crédit, Relances, accueil, verifier-base.mjs.';

-- 2. La fonction historique lit la vue.
CREATE OR REPLACE FUNCTION public.calculer_solde_client(p_tiers_id integer) RETURNS numeric
    LANGUAGE sql STABLE
    AS $$
  SELECT COALESCE((SELECT s.solde FROM public.soldes_clients s WHERE s.tiers_id = p_tiers_id), 0)::numeric;
$$;

COMMENT ON FUNCTION public.calculer_solde_client(integer) IS
  'Lot 04-A : solde client de la vue soldes_clients (reste dû − acomptes − avoirs à utiliser).';

-- 3. Les mouvements du compte client.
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
  -- L'application d'un acompte ou d'un avoir n'est qu'une mention.
  SELECT p.date_paiement::timestamp, 'paiement_client', COALESCE(p.reference, 'PAY-' || p.id)::text,
         ('Paiement sur ' || f.numero_facture || CASE WHEN f.statut = 'annulee' THEN ' (facture annulée)' ELSE '' END)::text,
         0, p.montant, NULL, p.id, f.id, 2, p.id
    FROM public.paiements p
    JOIN public.factures f ON f.id = p.facture_id
   WHERE f.tiers_id = p_tiers_id AND f.deleted_at IS NULL AND p.source <> 'acompte_application'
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
  -- Application d'un acompte, imputation d'un avoir : mention.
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
  -- Remboursement d'un avoir : débit.
  SELECT l.date_operation::timestamp, 'remboursement_avoir', l.document_numero::text,
         ('Remboursement de l''avoir ' || fa.numero_avoir)::text,
         l.montant_debit, 0, NULL, fa.id, NULL, 6, l.id
    FROM public.compte_client_lignes l
    JOIN public.factures_avoir fa ON fa.id = l.document_id AND l.document_numero = left('REMB-' || fa.numero_avoir, 100)
   WHERE fa.tiers_id = p_tiers_id AND fa.statut = 'utilise' AND fa.deleted_at IS NULL
     AND l.tiers_id = p_tiers_id AND l.type_operation = 'ajustement'
$$;

COMMENT ON FUNCTION public.mouvements_client(integer) IS
  'Lot 04-A : mouvements du compte client (relevé écran et PDF, contrôle de verifier-base.mjs). Σ (debit − credit) = solde de soldes_clients quand les restes suivent les mouvements ; application d''acompte et imputation d''avoir en mention (montant_mention). Trier par date, ordre, ligne_id.';

-- NOTICE.
DO $$
DECLARE
  d record;
  v_n integer;
  v_liste text;
BEGIN
  SELECT COALESCE(sum(s.solde) FILTER (WHERE s.solde > 0), 0) AS dette,
         count(*) FILTER (WHERE s.solde > 0) AS debiteurs,
         COALESCE(-sum(s.solde) FILTER (WHERE s.solde < 0), 0) AS credit,
         count(*) FILTER (WHERE s.solde < 0) AS crediteurs,
         COALESCE(sum(s.factures_dues), 0) AS dues,
         COALESCE(sum(s.acomptes_disponibles), 0) AS acomptes,
         COALESCE(sum(s.avoirs_disponibles), 0) AS avoirs
    INTO d
    FROM public.soldes_clients s;
  RAISE NOTICE '136 : dette clients % F nette des acomptes et avoirs (% client(s) doivent) ; la boutique doit % F à % client(s) ; factures dues % F, acomptes à utiliser % F, avoirs à utiliser % F',
    replace(to_char(round(d.dette), 'FM999,999,999,990'), ',', ' '), d.debiteurs,
    replace(to_char(round(d.credit), 'FM999,999,999,990'), ',', ' '), d.crediteurs,
    replace(to_char(round(d.dues), 'FM999,999,999,990'), ',', ' '),
    replace(to_char(round(d.acomptes), 'FM999,999,999,990'), ',', ' '),
    replace(to_char(round(d.avoirs), 'FM999,999,999,990'), ',', ' ');

  -- Qui change de solde : l'ancien calcul (instantané pris avant) contre le nouveau.
  SELECT count(*),
         string_agg(x.qui || ' : ' || x.avant || ' F → ' || x.apres || ' F', ', ' ORDER BY x.ecart DESC, x.id) FILTER (WHERE x.rang <= 10)
    INTO v_n, v_liste
    FROM (SELECT t.id,
                 COALESCE(t.code, 'n° ' || t.id) || ' (« ' || concat_ws(' ', t.raison_sociale, NULLIF(t.prenom, '')) || ' »)' AS qui,
                 replace(to_char(round(b.avant), 'FM999,999,999,990'), ',', ' ') AS avant,
                 replace(to_char(round(s.solde), 'FM999,999,999,990'), ',', ' ') AS apres,
                 abs(s.solde - b.avant) AS ecart,
                 row_number() OVER (ORDER BY abs(s.solde - b.avant) DESC, t.id) AS rang
            FROM pg_temp.soldes_avant_136 b
            JOIN public.tiers t ON t.id = b.id
            JOIN public.soldes_clients s ON s.tiers_id = b.id
           WHERE abs(s.solde - b.avant) >= 0.01) x;
  IF v_n > 0 THEN
    RAISE NOTICE '136 : % client(s) changent de solde (ancien calcul → nouveau : un acompte appliqué ne compte plus deux fois, un avoir utilisé n''est plus retiré, un acompte entamé ou remboursé en partie compte pour son reste) : %',
      v_n, v_liste || CASE WHEN v_n > 10 THEN ', …' ELSE '' END;
  END IF;

  -- Qui a un solde qui ne suit pas ses mouvements.
  SELECT count(*),
         string_agg(x.qui || ' : ' || x.restes || ' F d''après les restes, ' || x.flux || ' F d''après les mouvements', ', ' ORDER BY x.id DESC) FILTER (WHERE x.rang <= 10)
    INTO v_n, v_liste
    FROM (SELECT t.id,
                 COALESCE(t.code, 'n° ' || t.id) || ' (« ' || concat_ws(' ', t.raison_sociale, NULLIF(t.prenom, '')) || ' »)' AS qui,
                 replace(to_char(round(s.solde), 'FM999,999,999,990'), ',', ' ') AS restes,
                 replace(to_char(round(m.flux), 'FM999,999,999,990'), ',', ' ') AS flux,
                 row_number() OVER (ORDER BY t.id DESC) AS rang
            FROM public.tiers t
            JOIN public.soldes_clients s ON s.tiers_id = t.id
            CROSS JOIN LATERAL (SELECT COALESCE(sum(mc.debit - mc.credit), 0) AS flux
                                  FROM public.mouvements_client(t.id) mc) m
           WHERE abs(s.solde - m.flux) >= 1) x;
  IF v_n > 0 THEN
    RAISE NOTICE '136 : % client(s) dont le solde ne suit pas les mouvements (le plus souvent un acompte d''avant juillet 2026 compté sur une facture sans paiement) : % ; « Recalculer les soldes » les range (deploy/README.md, lot 04-A)',
      v_n, v_liste || CASE WHEN v_n > 10 THEN ', …' ELSE '' END;
  END IF;
END $$;

DROP TABLE pg_temp.soldes_avant_136;
