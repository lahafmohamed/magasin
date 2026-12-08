-- 135_contact_archive.sql
--
-- Lot 19-A : une dette ne disparaît pas avec son contact.
--
-- 1. `tiers.archive_le` : un contact archivé sort des listes et des recherches
--    de contacts (GET /tiers, /tiers/search) et garde tout le reste : fiche,
--    compte, relevé, paiements, acomptes. « Crédit clients » (Relances) part
--    des factures ouvertes, sans filtre sur le contact : il y reste tant qu'il
--    doit.
-- 2. `tiers_pieces(contact)` : la seule définition des pièces d'un contact.
--    Une ligne par table qui le désigne par une clé étrangère (17 tables ;
--    toute ligne compte, annulée ou supprimée comprise), plus « solde_client » /
--    « solde_fournisseur » quand un solde en cache n'est pas nul. Un contact qui
--    a des pièces ne se supprime pas (409) : il s'archive. Un client qui a des
--    pièces client (`cote = 'client'`) ne perd pas son rôle de client. Un test
--    compare la liste aux clés étrangères de `pg_constraint`.
-- 3. Rattrapage, seulement l'évident :
--    - le Client comptoir (code PASS) supprimé, sans rôle client ou avec un
--      plafond est rétabli : vivant, client, sans crédit ; son nom est gardé ;
--    - un contact supprimé qui a des pièces devient archivé (sa fiche s'ouvre
--      de nouveau depuis ses factures) ;
--    chaque changement est écrit au journal (`source = 'systeme'`). Les NOTICE
--    donnent les nombres et les codes ; un autre « Client comptoir » créé à la
--    main est seulement listé (fusion : lot 19-F).
-- Idempotente : rejouée, elle ne trouve plus rien à rattraper.

ALTER TABLE public.tiers ADD COLUMN IF NOT EXISTS archive_le timestamp without time zone;

COMMENT ON COLUMN public.tiers.archive_le IS
  'Lot 19-A : date d''archivage. Archivé = absent des listes et des recherches de contacts ; fiche, compte, paiements et « Crédit clients » le gardent.';

CREATE OR REPLACE FUNCTION public.tiers_pieces(p_tiers_id integer)
RETURNS TABLE (piece text, cote text, nombre bigint)
LANGUAGE sql STABLE
AS $$
  SELECT p.piece, p.cote, p.nombre
    FROM (
      SELECT 'factures'::text, 'client'::text, (SELECT count(*) FROM public.factures WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'devis', 'client', (SELECT count(*) FROM public.devis WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'bons_livraison', 'client', (SELECT count(*) FROM public.bons_livraison WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'factures_avoir', 'client', (SELECT count(*) FROM public.factures_avoir WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'retours', 'client', (SELECT count(*) FROM public.retours WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'acomptes_clients', 'client', (SELECT count(*) FROM public.acomptes_clients WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'compte_client_lignes', 'client', (SELECT count(*) FROM public.compte_client_lignes WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'commandes_fournisseur', 'fournisseur', (SELECT count(*) FROM public.commandes_fournisseur WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'factures_fournisseur', 'fournisseur', (SELECT count(*) FROM public.factures_fournisseur WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'acomptes_fournisseur', 'fournisseur', (SELECT count(*) FROM public.acomptes_fournisseur WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'compte_fournisseur_lignes', 'fournisseur', (SELECT count(*) FROM public.compte_fournisseur_lignes WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'produits', 'fournisseur', (SELECT count(*) FROM public.produits WHERE fournisseur_id = p_tiers_id)
      UNION ALL SELECT 'depenses', 'fournisseur', (SELECT count(*) FROM public.depenses WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'compensations', 'autre', (SELECT count(*) FROM public.compensations WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'ecritures_comptables', 'autre', (SELECT count(*) FROM public.ecritures_comptables WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'crm_interactions', 'autre', (SELECT count(*) FROM public.crm_interactions WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'crm_taches', 'autre', (SELECT count(*) FROM public.crm_taches WHERE tiers_id = p_tiers_id)
      UNION ALL SELECT 'solde_client', 'client',
        (SELECT count(*) FROM public.tiers t
          WHERE t.id = p_tiers_id
            AND (COALESCE(t.solde_client_actuel, 0) <> 0 OR COALESCE(t.acompte_client_disponible, 0) <> 0))
      UNION ALL SELECT 'solde_fournisseur', 'fournisseur',
        (SELECT count(*) FROM public.tiers t
          WHERE t.id = p_tiers_id AND COALESCE(t.solde_fournisseur_actuel, 0) <> 0)
    ) AS p (piece, cote, nombre)
   WHERE p.nombre > 0;
$$;

COMMENT ON FUNCTION public.tiers_pieces(integer) IS
  'Lot 19-A : pièces d''un contact, une ligne par table qui le désigne (toute ligne compte) et par solde en cache non nul. Seule définition : suppression, perte du rôle client, rattrapage de la 135, verifier-base.mjs.';

DO $$
DECLARE
  v_pass RECORD;
  r RECORD;
  v_archives text[] := '{}';
  v_doublons text;
BEGIN
  -- 1. Le Client comptoir.
  SELECT id, deleted_at, est_client, credit_max INTO v_pass FROM public.tiers WHERE code = 'PASS';
  IF FOUND AND (v_pass.deleted_at IS NOT NULL OR NOT v_pass.est_client OR v_pass.credit_max IS DISTINCT FROM 0) THEN
    UPDATE public.tiers
       SET deleted_at = NULL, est_client = true, credit_max = 0, updated_at = CURRENT_TIMESTAMP
     WHERE id = v_pass.id;
    INSERT INTO public.audit_log
      (user_id, action, table_name, record_id, old_values, new_values,
       document_numero, montant, motif, magasin_id, source)
    VALUES
      (NULL, 'update', 'tiers', v_pass.id,
       jsonb_build_object('deleted_at', v_pass.deleted_at, 'est_client', v_pass.est_client, 'credit_max', v_pass.credit_max),
       jsonb_build_object('deleted_at', NULL, 'est_client', true, 'credit_max', 0),
       'PASS', NULL, 'Lot 19-A : le Client comptoir sert aux ventes de passage, il ne se supprime pas et n''a pas de crédit', NULL, 'systeme');
    RAISE NOTICE '135 : Client comptoir (PASS) rétabli (%) : vivant, client, sans crédit',
      concat_ws(', ',
        CASE WHEN v_pass.deleted_at IS NOT NULL THEN 'il était supprimé' END,
        CASE WHEN NOT v_pass.est_client THEN 'il n''était plus client' END,
        CASE WHEN v_pass.credit_max IS DISTINCT FROM 0 THEN 'il avait un plafond' END);
  END IF;

  -- 2. Les contacts supprimés qui ont des pièces deviennent archivés.
  FOR r IN
    SELECT t.id, t.code, t.deleted_at
      FROM public.tiers t
     WHERE t.deleted_at IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.tiers_pieces(t.id))
     ORDER BY t.id
  LOOP
    UPDATE public.tiers SET archive_le = r.deleted_at, deleted_at = NULL WHERE id = r.id;
    INSERT INTO public.audit_log
      (user_id, action, table_name, record_id, old_values, new_values,
       document_numero, montant, motif, magasin_id, source)
    VALUES
      (NULL, 'archiver', 'tiers', r.id,
       jsonb_build_object('deleted_at', r.deleted_at),
       jsonb_build_object('archive_le', r.deleted_at),
       r.code, NULL, 'Lot 19-A : un contact qui a des pièces s''archive au lieu d''être supprimé', NULL, 'systeme');
    v_archives := v_archives || COALESCE(r.code, 'n° ' || r.id);
  END LOOP;
  IF cardinality(v_archives) > 0 THEN
    RAISE NOTICE '135 : % contact(s) supprimé(s) qui ont des pièces passent archivés (absents des listes et des recherches, gardés aux Relances tant qu''ils doivent) : %',
      cardinality(v_archives), array_to_string(v_archives, ', ');
  END IF;

  -- 3. Un autre « Client comptoir » créé à la main : listé, jamais touché.
  SELECT string_agg(COALESCE(code, 'n° ' || id) || ' (« ' || raison_sociale || ' »)', ', ' ORDER BY id)
    INTO v_doublons
    FROM public.tiers
   WHERE code IS DISTINCT FROM 'PASS'
     AND deleted_at IS NULL
     AND lower(regexp_replace(btrim(raison_sociale), '\s+', ' ', 'g')) IN (
           'client comptoir', 'clients comptoir', 'comptoir',
           'client passager', 'clients passagers', 'passager',
           'client de passage', 'clients de passage',
           'client divers', 'clients divers', 'divers client', 'divers clients');
  IF v_doublons IS NOT NULL THEN
    RAISE NOTICE '135 : autre(s) client(s) de passage créé(s) à la main, à côté du Client comptoir (PASS) : % — rien n''est changé (fusion : lot 19-F)', v_doublons;
  END IF;
END $$;
