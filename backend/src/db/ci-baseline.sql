-- nolyx-derniere-migration: 147_index_mesures.sql
-- (lot 28-E) Dernière migration contenue dans ce fichier. ci-db-setup.mjs ne marque
-- faites que les migrations jusqu'à celle-ci et joue les suivantes. À mettre à jour
-- à chaque régénération (pg_dump --schema-only) ou ajout à la main.
--
-- PostgreSQL database dump
--

\restrict 32QMuwd3Eiz42CTsrmBHOioeAIafYgnOc7eepkuRQKXhQhqtisRdK3N4pk9IcAj

-- Dumped from database version 18.3
-- Dumped by pg_dump version 18.3

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: pg_trgm; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;


--
-- Name: EXTENSION pg_trgm; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION pg_trgm IS 'text similarity measurement and index searching based on trigrams';


--
-- Name: transfer_statut_new; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.transfer_statut_new AS ENUM (
    'en_preparation',
    'en_cours',
    'livre',
    'annule',
    'retourne'
);


--
-- Name: adjust_stock_at_location(integer, integer, integer, character varying); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.adjust_stock_at_location(p_produit_id integer, p_location_id integer, p_quantity integer, p_operation character varying) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_current_stock INTEGER;
  v_new_stock INTEGER;
BEGIN
  -- Get current stock at location
  SELECT COALESCE(quantite, 0) INTO v_current_stock
  FROM stock_par_location
  WHERE produit_id = p_produit_id AND location_id = p_location_id;
  
  -- Calculate new stock
  IF p_operation = 'add' THEN
    v_new_stock := v_current_stock + p_quantity;
  ELSIF p_operation = 'remove' THEN
    IF v_current_stock < p_quantity THEN
      RAISE EXCEPTION 'Insufficient stock at location % for product %', p_location_id, p_produit_id;
    END IF;
    v_new_stock := v_current_stock - p_quantity;
  ELSE
    RAISE EXCEPTION 'Invalid operation: %', p_operation;
  END IF;
  
  -- Update or insert
  INSERT INTO stock_par_location (produit_id, location_id, quantite)
  VALUES (p_produit_id, p_location_id, v_new_stock)
  ON CONFLICT (produit_id, location_id) 
  DO UPDATE SET quantite = v_new_stock;
END;
$$;


--
-- Name: assert_ecriture_period_open(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.assert_ecriture_period_open() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_statut TEXT;
  v_month  INT;
  v_year   INT;
BEGIN
  -- Check the NEW period (INSERT / UPDATE target) and the OLD period
  -- (UPDATE source / DELETE) — a closed period blocks both moving in and
  -- mutating/removing an existing posting.
  FOR v_year, v_month IN
    SELECT DISTINCT EXTRACT(YEAR FROM d)::int, EXTRACT(MONTH FROM d)::int
    FROM (VALUES
      (CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN NEW.date_ecriture END),
      (CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN OLD.date_ecriture END)
    ) AS v(d)
    WHERE d IS NOT NULL
  LOOP
    SELECT statut INTO v_statut
    FROM periodes_comptables
    WHERE exercice = v_year AND periode = v_month;

    IF v_statut = 'fermee' THEN
      RAISE EXCEPTION 'Periode comptable %/% est cloturee. Aucune ecriture autorisee.',
        LPAD(v_month::text, 2, '0'), v_year
        USING ERRCODE = 'P0001';
    END IF;
  END LOOP;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: calculer_solde_client(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.calculer_solde_client(p_tiers_id integer) RETURNS numeric
    LANGUAGE sql STABLE
    AS $$
  SELECT COALESCE((SELECT s.solde FROM public.soldes_clients s WHERE s.tiers_id = p_tiers_id), 0)::numeric;
$$;


--
-- Name: calculer_solde_fournisseur(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.calculer_solde_fournisseur(p_tiers_id integer) RETURNS numeric
    LANGUAGE plpgsql
    AS $$
DECLARE v_solde NUMERIC(15,2);
BEGIN
  SELECT
    COALESCE(SUM(ff.total), 0)
    - COALESCE((
        SELECT SUM(pf.montant)
        FROM paiements_fournisseur pf
        JOIN factures_fournisseur ff2 ON ff2.id = pf.facture_id
        WHERE ff2.tiers_id = p_tiers_id
          AND pf.deleted_at IS NULL
      ), 0)
    - COALESCE((
        SELECT SUM(af.montant_restant)
        FROM acomptes_fournisseur af
        WHERE af.tiers_id = p_tiers_id
          AND af.statut IN ('disponible', 'partiellement_utilise')
          AND af.deleted_at IS NULL
      ), 0)
  INTO v_solde
  FROM factures_fournisseur ff
  WHERE ff.tiers_id = p_tiers_id
    AND ff.statut != 'annulee';

  RETURN COALESCE(v_solde, 0);
END;
$$;


--
-- Name: calculer_solde_net(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.calculer_solde_net(p_tiers_id integer) RETURNS numeric
    LANGUAGE plpgsql
    AS $$
BEGIN
  RETURN calculer_solde_client(p_tiers_id) - calculer_solde_fournisseur(p_tiers_id);
END;
$$;


--
-- Name: create_avoir_from_retour(integer, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_avoir_from_retour(p_retour_id integer, p_user_id integer) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_retour      RECORD;
  v_avoir_id    INTEGER;
  v_numero      VARCHAR(50);
  v_existant    VARCHAR(50);
  v_total       NUMERIC(15, 2);
  v_nb_factures INTEGER;
  v_facture_id  INTEGER;
  v_location_id INTEGER;
BEGIN
  SELECT * INTO v_retour FROM retours WHERE id = p_retour_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Retour introuvable.' USING ERRCODE = 'HK404';
  END IF;

  IF v_retour.statut IS DISTINCT FROM 'traite' THEN
    RAISE EXCEPTION 'Approuvez le retour % avant de créer son avoir.', v_retour.numero_retour
      USING ERRCODE = 'HK409';
  END IF;

  SELECT numero_avoir INTO v_existant
    FROM factures_avoir
   WHERE retour_id = p_retour_id
     AND deleted_at IS NULL
     AND statut IS DISTINCT FROM 'annule'
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Le retour % a déjà son avoir : %.', v_retour.numero_retour, v_existant
      USING ERRCODE = 'HK409';
  END IF;

  SELECT COALESCE(SUM(total_ligne), 0), COUNT(DISTINCT facture_id), MIN(facture_id)
    INTO v_total, v_nb_factures, v_facture_id
    FROM retour_lignes
   WHERE retour_id = p_retour_id;

  IF v_total <= 0 THEN
    RAISE EXCEPTION 'Le retour % n’a aucun montant à rembourser.', v_retour.numero_retour
      USING ERRCODE = 'HK422';
  END IF;

  -- Facture d'origine : seulement quand le retour n'en concerne qu'une.
  IF v_nb_factures <> 1 THEN
    v_facture_id := NULL;
  ELSE
    SELECT location_id INTO v_location_id FROM factures WHERE id = v_facture_id;
  END IF;
  -- Lot 05-C/1 : la boutique du retour (là où le client a rapporté l'article)
  -- passe avant celle de la facture : le remboursement sort de son tiroir.
  v_location_id := COALESCE(v_retour.location_id, v_location_id);

  -- Même séquence et même format que NumberingService ('avoir').
  v_numero := 'AVOIR-' || EXTRACT(YEAR FROM CURRENT_DATE)::int || '-'
              || LPAD(nextval('avoir_seq')::text, 5, '0');

  INSERT INTO factures_avoir (
    numero_avoir, tiers_id, facture_origine_id, retour_id, date_avoir,
    sous_total, tva, total, total_ht, total_ttc,
    statut, avoir_type, notes, location_id, cree_par
  ) VALUES (
    v_numero, v_retour.tiers_id, v_facture_id, p_retour_id, CURRENT_DATE,
    v_total, 0, v_total, v_total, v_total,          -- pas de TVA (027)
    'valide', 'retour', 'Avoir du retour ' || v_retour.numero_retour, v_location_id, p_user_id
  ) RETURNING id INTO v_avoir_id;

  -- Lot 05-A/2 : chaque ligne d'avoir garde la ligne vendue qu'elle crédite.
  INSERT INTO document_lignes (document_type, document_id, produit_id, description, quantite, prix_unitaire, total_ligne, parent_ligne_id)
  SELECT 'avoir', v_avoir_id, rl.produit_id, p.nom, rl.quantite, rl.prix_unitaire, rl.total_ligne, rl.document_ligne_id
    FROM retour_lignes rl
    LEFT JOIN produits p ON p.id = rl.produit_id
   WHERE rl.retour_id = p_retour_id
   ORDER BY rl.id;

  INSERT INTO compte_client_lignes (
    tiers_id, type_operation, document_id, document_numero,
    montant_debit, montant_credit, notes, cree_par
  ) VALUES (
    v_retour.tiers_id, 'avoir', v_avoir_id, v_numero,
    0, v_total, 'Avoir ' || v_numero || ' du retour ' || v_retour.numero_retour, p_user_id
  );

  RETURN v_avoir_id;
END;
$$;


--
-- Name: create_ecritures_facture_client(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_ecritures_facture_client() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
      DECLARE
        compte_vente_id INTEGER;
        compte_tva_id INTEGER;
        compte_client_id INTEGER;
      BEGIN
        compte_vente_id := ensure_plan_compte('701', 'Ventes de marchandises', 'produit', 'classe7');
        compte_tva_id := ensure_plan_compte('4457', 'TVA collectee', 'passif', 'classe4');
        compte_client_id := ensure_plan_compte('411', 'Clients', 'actif', 'classe4');

        INSERT INTO ecritures_comptables (numero_piece, date_ecriture, journal, piece_id, piece_type, ligne_numero, compte_id, debit, credit, libelle)
        VALUES (NEW.numero_facture, NEW.date_facture, 'VENTES', NEW.id, 'facture', 1, compte_client_id, NEW.total, 0, 'Vente client - ' || NEW.numero_facture);

        INSERT INTO ecritures_comptables (numero_piece, date_ecriture, journal, piece_id, piece_type, ligne_numero, compte_id, debit, credit, libelle)
        VALUES (NEW.numero_facture, NEW.date_facture, 'VENTES', NEW.id, 'facture', 2, compte_vente_id, 0, NEW.sous_total, 'Chiffre d''affaires - ' || NEW.numero_facture);

        IF NEW.tva > 0 THEN
          INSERT INTO ecritures_comptables (numero_piece, date_ecriture, journal, piece_id, piece_type, ligne_numero, compte_id, debit, credit, libelle)
          VALUES (NEW.numero_facture, NEW.date_facture, 'VENTES', NEW.id, 'facture', 3, compte_tva_id, 0, NEW.tva, 'TVA collectee - ' || NEW.numero_facture);
        END IF;

        RETURN NEW;
      END;
      $$;


--
-- Name: create_ecritures_facture_fournisseur(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_ecritures_facture_fournisseur() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
      DECLARE
        compte_achat_id INTEGER;
        compte_tva_id INTEGER;
        compte_fournisseur_id INTEGER;
      BEGIN
        compte_achat_id := ensure_plan_compte('601', 'Achats de marchandises', 'charge', 'classe6');
        compte_tva_id := ensure_plan_compte('4456', 'TVA déductible', 'actif', 'classe4');
        compte_fournisseur_id := ensure_plan_compte('401', 'Fournisseurs', 'passif', 'classe4');

        INSERT INTO ecritures_comptables (numero_piece, date_ecriture, journal, piece_id, piece_type, ligne_numero, compte_id, debit, credit, libelle)
        VALUES (NEW.numero_facture_interne, NEW.date_facture, 'ACHATS', NEW.id, 'facture_fournisseur', 1, compte_achat_id, NEW.sous_total, 0, 'Achat marchandises - ' || NEW.numero_facture_fournisseur);

        IF NEW.tva > 0 THEN
          INSERT INTO ecritures_comptables (numero_piece, date_ecriture, journal, piece_id, piece_type, ligne_numero, compte_id, debit, credit, libelle)
          VALUES (NEW.numero_facture_interne, NEW.date_facture, 'ACHATS', NEW.id, 'facture_fournisseur', 2, compte_tva_id, NEW.tva, 0, 'TVA deductible - ' || NEW.numero_facture_fournisseur);
        END IF;

        INSERT INTO ecritures_comptables (numero_piece, date_ecriture, journal, piece_id, piece_type, ligne_numero, compte_id, debit, credit, libelle)
        VALUES (NEW.numero_facture_interne, NEW.date_facture, 'ACHATS', NEW.id, 'facture_fournisseur', 3, compte_fournisseur_id, 0, NEW.total, 'Dette fournisseur - ' || NEW.numero_facture_fournisseur);

        RETURN NEW;
      END;
      $$;


--
-- Name: enforce_acompte_application_cap(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.enforce_acompte_application_cap() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_total_applied NUMERIC(15,2);
  v_montant_acompte NUMERIC(15,2);
  v_rembourse NUMERIC(15,2);
BEGIN
  SELECT COALESCE(SUM(montant),0) INTO v_total_applied
    FROM acompte_applications WHERE acompte_id = NEW.acompte_id;
  SELECT montant, COALESCE(montant_rembourse, 0) INTO v_montant_acompte, v_rembourse
    FROM acomptes_clients WHERE id = NEW.acompte_id;
  IF v_total_applied > v_montant_acompte - v_rembourse THEN
    RAISE EXCEPTION 'Application dépasse le montant disponible de l''acompte (%/% dont % remboursé)',
      v_total_applied, v_montant_acompte, v_rembourse;
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: enforce_acompte_fournisseur_application_cap(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.enforce_acompte_fournisseur_application_cap() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_total_applied   NUMERIC(15,2);
  v_montant_acompte NUMERIC(15,2);
  v_rembourse       NUMERIC(15,2);
BEGIN
  SELECT COALESCE(SUM(montant),0) INTO v_total_applied
    FROM acompte_applications_fournisseur WHERE acompte_id = NEW.acompte_id;
  SELECT montant, COALESCE(montant_rembourse, 0) INTO v_montant_acompte, v_rembourse
    FROM acomptes_fournisseur WHERE id = NEW.acompte_id;

  IF v_total_applied > v_montant_acompte - v_rembourse + 0.005 THEN
    RAISE EXCEPTION
      'Σ(applications)=%, dépasse le disponible de l''acompte_fournisseur #% (montant=%, remboursé=%)',
      v_total_applied, NEW.acompte_id, v_montant_acompte, v_rembourse;
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: enforce_mouvement_append_only(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.enforce_mouvement_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_statut VARCHAR(20);
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Un mouvement de caisse ne se supprime pas (mouvement n° %) : enregistrez un mouvement inverse.', OLD.id;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Seuls le lien d'annulation (reversed_by_mouvement_id) et les dates de
    -- mise à jour peuvent changer ; jamais le montant, le mode, la référence
    -- ni l'origine.
    IF NEW.montant IS DISTINCT FROM OLD.montant
      OR NEW.type IS DISTINCT FROM OLD.type
      OR NEW.categorie IS DISTINCT FROM OLD.categorie
      OR NEW.reference_type IS DISTINCT FROM OLD.reference_type
      OR NEW.reference_id IS DISTINCT FROM OLD.reference_id
      OR NEW.methode_paiement IS DISTINCT FROM OLD.methode_paiement
      OR NEW.reference_externe IS DISTINCT FROM OLD.reference_externe
      OR NEW.session_caisse_id IS DISTINCT FROM OLD.session_caisse_id
    THEN
      RAISE EXCEPTION 'Le mouvement de caisse n° % ne peut plus être modifié : enregistrez un mouvement inverse.', OLD.id;
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT statut INTO v_statut FROM sessions_caisse WHERE id = NEW.session_caisse_id;
    IF v_statut IS NULL THEN
      RAISE EXCEPTION 'Session de caisse n° % introuvable.', NEW.session_caisse_id;
    END IF;
    IF v_statut <> 'ouverte' THEN
      RAISE EXCEPTION 'La session de caisse n° % est clôturée : impossible d’ajouter un mouvement.', NEW.session_caisse_id;
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;


--
-- Name: enforce_mouvement_magasin_coherence(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.enforce_mouvement_magasin_coherence() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_session_magasin INTEGER;
BEGIN
  IF NEW.magasin_id IS NULL THEN
    -- Auto-fill from session
    SELECT magasin_id INTO NEW.magasin_id
      FROM sessions_caisse WHERE id = NEW.session_caisse_id;
    RETURN NEW;
  END IF;

  SELECT magasin_id INTO v_session_magasin
    FROM sessions_caisse WHERE id = NEW.session_caisse_id;

  IF v_session_magasin IS NOT NULL AND v_session_magasin <> NEW.magasin_id THEN
    RAISE EXCEPTION
      'mouvements_caisse.magasin_id (%) ne correspond pas à sessions_caisse.magasin_id (%) pour session %',
      NEW.magasin_id, v_session_magasin, NEW.session_caisse_id;
  END IF;

  RETURN NEW;
END;
$$;


--
-- Name: enforce_paiement_espece_mouvement(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.enforce_paiement_espece_mouvement() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_methode TEXT;
  v_source  TEXT;
  v_mvt     INTEGER;
  v_deleted TIMESTAMP;
BEGIN
  -- Re-fetch current row state at commit time (deferred trigger captures
  -- NEW from the queueing event; need fresh state to see later UPDATEs).
  SELECT methode_paiement, source, mouvement_caisse_id, deleted_at
    INTO v_methode, v_source, v_mvt, v_deleted
  FROM paiements WHERE id = NEW.id;

  -- Row deleted within tx? skip.
  IF NOT FOUND OR v_deleted IS NOT NULL THEN
    RETURN NEW;
  END IF;

  IF v_methode = 'espece'
     AND v_source = 'direct'
     AND v_mvt IS NULL
  THEN
    RAISE EXCEPTION
      'paiement % (espece/direct) sans mouvement_caisse_id à la fin de la transaction',
      NEW.id;
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: FUNCTION enforce_paiement_espece_mouvement(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.enforce_paiement_espece_mouvement() IS 'Deferred check: paiement espece+direct must end transaction with mouvement_caisse_id set. Fires at COMMIT only.';


--
-- Name: enforce_stock_valeur_invariant(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.enforce_stock_valeur_invariant() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.valeur_stock := ROUND(COALESCE(NEW.quantite, 0) * COALESCE(NEW.cmp, 0), 2);
  RETURN NEW;
END;
$$;


--
-- Name: enregistrer_commission_vente(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.enregistrer_commission_vente() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_user_id  INTEGER;
  v_employe  RECORD;
BEGIN
  -- Vendeur : créateur de la facture, sinon du BL, sinon du devis d'origine.
  v_user_id := COALESCE(
    NEW.cree_par,
    (SELECT bl.cree_par FROM bons_livraison bl WHERE bl.id = NEW.bl_id),
    (SELECT d.cree_par  FROM devis d          WHERE d.id  = NEW.devis_id)
  );

  IF v_user_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT e.id, e.commission_taux
    INTO v_employe
    FROM employes e
   WHERE e.utilisateur_id = v_user_id
     AND e.actif = true
     AND COALESCE(e.commission_taux, 0) > 0
   LIMIT 1;

  -- Utilisateur sans fiche employé, employé inactif, ou taux à 0 : rien à faire.
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  INSERT INTO commissions_ventes (
    employe_id, facture_id, montant_vente,
    taux_commission, montant_commission, date_vente, statut
  ) VALUES (
    v_employe.id,
    NEW.id,
    NEW.total,
    v_employe.commission_taux,
    ROUND(NEW.total * v_employe.commission_taux / 100, 2),
    COALESCE(NEW.date_facture::date, CURRENT_DATE),
    'en_attente'
  )
  ON CONFLICT (employe_id, facture_id) DO NOTHING;

  RETURN NEW;
END;
$$;


--
-- Name: FUNCTION enregistrer_commission_vente(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.enregistrer_commission_vente() IS 'Enregistre la commission du vendeur à la création d''une facture. Vendeur = factures.cree_par, sinon créateur du BL, sinon du devis.';


--
-- Name: ensure_plan_compte(character varying, character varying, character varying, character varying); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.ensure_plan_compte(p_numero character varying, p_intitule character varying, p_type_compte character varying, p_categorie character varying) RETURNS integer
    LANGUAGE plpgsql
    AS $$
      DECLARE
        v_compte_id INTEGER;
      BEGIN
        SELECT id INTO v_compte_id
        FROM plan_comptable
        WHERE numero = p_numero;

        IF v_compte_id IS NULL THEN
          INSERT INTO plan_comptable (numero, intitule, type_compte, categorie)
          VALUES (p_numero, p_intitule, p_type_compte, p_categorie)
          ON CONFLICT (numero) DO UPDATE
            SET intitule = EXCLUDED.intitule,
                type_compte = EXCLUDED.type_compte,
                categorie = EXCLUDED.categorie
          RETURNING id INTO v_compte_id;
        END IF;

        RETURN v_compte_id;
      END;
      $$;


--
-- Name: generate_demande_numero(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.generate_demande_numero() RETURNS character varying
    LANGUAGE plpgsql
    AS $$
DECLARE
    v_year INTEGER;
    v_seq INTEGER;
    v_numero VARCHAR(50);
BEGIN
    v_year := EXTRACT(YEAR FROM CURRENT_DATE);
    SELECT nextval('demande_reappro_numero_seq') INTO v_seq;
    v_numero := 'DEM-' || v_year || '-' || LPAD(v_seq::TEXT, 5, '0');
    RETURN v_numero;
END;
$$;


--
-- Name: FUNCTION generate_demande_numero(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.generate_demande_numero() IS 'Generates atomic demande numbers (DEM-YYYY-NNNNN)';


--
-- Name: generate_tiers_code(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.generate_tiers_code() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.code IS NULL OR NEW.code = '' THEN
    NEW.code := 'TI-' || LPAD(NEW.id::text, 5, '0');
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: get_stock_at_location(integer, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_stock_at_location(p_produit_id integer, p_location_id integer DEFAULT NULL::integer) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_stock INTEGER;
BEGIN
  IF p_location_id IS NULL THEN
    -- Get total across all active locations
    SELECT COALESCE(SUM(spl.quantite), 0) INTO v_stock
    FROM stock_par_location spl
    JOIN stock_locations sl ON spl.location_id = sl.id
    WHERE spl.produit_id = p_produit_id AND sl.actif = true;
  ELSE
    -- Get stock at specific location
    SELECT COALESCE(quantite, 0) INTO v_stock
    FROM stock_par_location
    WHERE produit_id = p_produit_id AND location_id = p_location_id;
  END IF;
  
  RETURN v_stock;
END;
$$;


--
-- Name: get_user_default_location_id(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_user_default_location_id(p_user_id integer) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE
    v_location_id INTEGER;
BEGIN
    SELECT location_id INTO v_location_id FROM user_location_roles
    WHERE utilisateur_id = p_user_id AND est_defaut = true LIMIT 1;
    IF v_location_id IS NULL THEN
        SELECT location_id INTO v_location_id FROM user_location_roles
        WHERE utilisateur_id = p_user_id LIMIT 1;
    END IF;
    RETURN v_location_id;
END;
$$;


--
-- Name: log_demande_state_change(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.log_demande_state_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_acteur INTEGER;
BEGIN
  -- Only log if status actually changed
  IF OLD.statut IS DISTINCT FROM NEW.statut THEN
    BEGIN
      v_acteur := NULLIF(current_setting('hitek.acteur_id', true), '')::integer;
    EXCEPTION WHEN invalid_text_representation THEN
      v_acteur := NULL;
    END;

    IF v_acteur IS NULL THEN
      v_acteur := CASE NEW.statut
        WHEN 'envoyee'                 THEN NEW.created_by_user_id
        WHEN 'approuvee'               THEN NEW.decided_by_user_id
        WHEN 'partiellement_approuvee' THEN NEW.decided_by_user_id
        WHEN 'refusee'                 THEN NEW.decided_by_user_id
        WHEN 'en_cours'                THEN NEW.executed_by_user_id
        WHEN 'livree'                  THEN NEW.executed_by_user_id
        WHEN 'cloturee'                THEN NEW.closed_by_user_id
        ELSE NULL
      END;
    END IF;

    INSERT INTO demandes_reapprovisionnement_history (
      demande_id,
      from_statut,
      to_statut,
      user_id,
      payload
    ) VALUES (
      NEW.id,
      OLD.statut,
      NEW.statut,
      v_acteur,
      jsonb_build_object(
        'decided_by_user_id', NEW.decided_by_user_id,
        'executed_by_user_id', NEW.executed_by_user_id,
        'closed_by_user_id', NEW.closed_by_user_id,
        'raison_refus', NEW.raison_refus,
        'transfert_id', NEW.transfert_id
      )
    );
  END IF;

  RETURN NEW;
END;
$$;


--
-- Name: sync_acompte_after_application(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.sync_acompte_after_application() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_acompte_id INTEGER;
  v_total_applied NUMERIC(15,2);
  v_montant NUMERIC(15,2);
  v_rembourse NUMERIC(15,2);
  v_new_restant NUMERIC(15,2);
  v_new_statut VARCHAR(30);
BEGIN
  v_acompte_id := COALESCE(NEW.acompte_id, OLD.acompte_id);
  SELECT COALESCE(SUM(montant),0) INTO v_total_applied
    FROM acompte_applications WHERE acompte_id = v_acompte_id;
  SELECT montant, COALESCE(montant_rembourse, 0) INTO v_montant, v_rembourse
    FROM acomptes_clients WHERE id = v_acompte_id;

  v_new_restant := GREATEST(v_montant - v_total_applied - v_rembourse, 0);
  IF v_new_restant <= 0.005 THEN
    v_new_statut := 'utilise';
    v_new_restant := 0;
  ELSIF v_total_applied <= 0.005 THEN
    v_new_statut := 'disponible';
  ELSE
    v_new_statut := 'partiellement_utilise';
  END IF;

  UPDATE acomptes_clients
    SET montant_restant = v_new_restant,
        statut = CASE WHEN statut = 'rembourse' THEN 'rembourse' ELSE v_new_statut END,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = v_acompte_id;

  RETURN COALESCE(NEW, OLD);
END;
$$;


--
-- Name: sync_acompte_fournisseur_state(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.sync_acompte_fournisseur_state() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_acompte_id      INTEGER;
  v_total_applied   NUMERIC(15,2);
  v_montant_total   NUMERIC(15,2);
  v_rembourse       NUMERIC(15,2);
  v_montant_restant NUMERIC(15,2);
  v_statut          VARCHAR(30);
  v_deja_rembourse  BOOLEAN;
BEGIN
  v_acompte_id := COALESCE(NEW.acompte_id, OLD.acompte_id);

  SELECT COALESCE(SUM(montant),0) INTO v_total_applied
    FROM acompte_applications_fournisseur WHERE acompte_id = v_acompte_id;

  SELECT montant, COALESCE(montant_rembourse, 0), statut = 'rembourse'
    INTO v_montant_total, v_rembourse, v_deja_rembourse
    FROM acomptes_fournisseur WHERE id = v_acompte_id;

  v_montant_restant := GREATEST(v_montant_total - v_total_applied - v_rembourse, 0);

  IF v_deja_rembourse THEN
    v_statut := 'rembourse';
  ELSIF v_montant_restant <= 0.005 THEN
    v_statut := 'utilise';
  ELSIF v_total_applied <= 0.005 THEN
    v_statut := 'disponible';
  ELSE
    v_statut := 'partiellement_utilise';
  END IF;

  UPDATE acomptes_fournisseur
  SET montant_restant = v_montant_restant,
      statut = v_statut,
      updated_at = CURRENT_TIMESTAMP
  WHERE id = v_acompte_id;

  RETURN COALESCE(NEW, OLD);
END;
$$;


--
-- Name: sync_cmp_to_produit(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.sync_cmp_to_produit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE produits
  SET prix_achat = NEW.cmp
  WHERE id = NEW.produit_id
    AND (prix_achat IS NULL OR prix_achat = 0 OR prix_achat != NEW.cmp);
  RETURN NEW;
END;
$$;


--
-- Name: sync_demande_on_transfer_change(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.sync_demande_on_transfer_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF NEW.statut::text = 'livre' AND OLD.statut::text != 'livre' AND NEW.demande_id IS NOT NULL THEN
        UPDATE demandes_reapprovisionnement
        SET statut = 'livree', date_livraison = CURRENT_TIMESTAMP
        WHERE id = NEW.demande_id AND statut = 'en_cours';
    END IF;
    IF NEW.demande_id IS NOT NULL AND TG_OP = 'INSERT' THEN
        UPDATE demandes_reapprovisionnement
        SET statut = 'en_cours', transfert_id = NEW.id, date_execution = CURRENT_TIMESTAMP
        WHERE id = NEW.demande_id AND statut IN ('approuvee', 'partiellement_approuvee');
    END IF;
    RETURN NEW;
END;
$$;


--
-- Name: update_crm_timestamp(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_crm_timestamp() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;


--
-- Name: update_facture_fournisseur_payment_status(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_facture_fournisseur_payment_status() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_facture_id INTEGER;
  total_due    NUMERIC(15,2);
  total_paid   NUMERIC(15,2);
BEGIN
  v_facture_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.facture_id ELSE NEW.facture_id END;
  SELECT total INTO total_due FROM factures_fournisseur WHERE id = v_facture_id;
  SELECT COALESCE(SUM(montant), 0) INTO total_paid
  FROM paiements_fournisseur
  WHERE facture_id = v_facture_id
    AND deleted_at IS NULL;
  UPDATE factures_fournisseur SET
    montant_paye = total_paid,
    reste_due    = total_due - total_paid,
    statut = CASE
      WHEN total_paid = 0         THEN 'en_attente'
      WHEN total_paid < total_due THEN 'partiellement_payee'
      ELSE 'payee'
    END
  WHERE id = v_facture_id;
  RETURN COALESCE(NEW, OLD);
END;
$$;


--
-- Name: update_facture_ht_ttc(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_facture_ht_ttc() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.total_ht  := NEW.sous_total;
  NEW.total_ttc := NEW.total;
  RETURN NEW;
END;
$$;


--
-- Name: update_facture_on_payment_delete(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_facture_on_payment_delete() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
      DECLARE
        total_due NUMERIC(10, 2);
        total_paid NUMERIC(10, 2);
      BEGIN
        -- Get invoice total
        SELECT total INTO total_due FROM factures WHERE id = OLD.facture_id;
        
        -- Calculate total payments (excluding deleted one)
        SELECT COALESCE(SUM(montant), 0) INTO total_paid 
        FROM paiements 
        WHERE facture_id = OLD.facture_id;
        
        -- Update invoice status, montant_paye and remaining_due
        UPDATE factures 
        SET 
          montant_paye = total_paid,
          remaining_due = total_due - total_paid,
          statut = CASE
            WHEN total_paid = 0 THEN 'en_attente'
            WHEN total_paid < total_due THEN 'partielle'
            WHEN total_paid >= total_due THEN 'payee'
          END
        WHERE id = OLD.facture_id;
        
        RETURN OLD;
      END;
      $$;


--
-- Name: update_facture_payment_status(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_facture_payment_status() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_facture_id  INTEGER;
  total_due     NUMERIC(15,2);
  total_paid    NUMERIC(15,2);
BEGIN
  v_facture_id := COALESCE(NEW.facture_id, OLD.facture_id);
  SELECT total INTO total_due FROM factures WHERE id = v_facture_id;
  SELECT COALESCE(SUM(montant), 0) INTO total_paid
  FROM paiements WHERE facture_id = v_facture_id;
  UPDATE factures SET
    montant_paye = total_paid,
    remaining_due = total_due - total_paid,
    statut = CASE
      WHEN total_paid = 0          THEN 'en_attente'
      WHEN total_paid < total_due  THEN 'partielle'
      ELSE 'payee'
    END
  WHERE id = v_facture_id;
  RETURN COALESCE(NEW, OLD);
END;
$$;


--
-- Name: update_produits_stock_from_locations(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_produits_stock_from_locations() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- Lot 05-C/2 : le stock d'un produit est son stock vendable.
  UPDATE produits
  SET stock = stock_vendable(COALESCE(NEW.produit_id, OLD.produit_id))
  WHERE id = COALESCE(NEW.produit_id, OLD.produit_id);

  RETURN COALESCE(NEW, OLD);
END;
$$;


--
-- Name: update_updated_at_column(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_updated_at_column() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$;

--
-- Name: produits_maj_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.produits_maj_updated_at() RETURNS trigger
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

--
-- Name: valeur_stock_au_cout(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.valeur_stock_au_cout(p_location_id integer DEFAULT NULL::integer) RETURNS numeric
    LANGUAGE sql STABLE
    AS $$
  SELECT COALESCE(SUM(spl.valeur_stock), 0)::numeric(15,2)
  FROM public.stock_par_location spl
  JOIN public.stock_locations sl ON sl.id = spl.location_id AND sl.actif
  JOIN public.produits p ON p.id = spl.produit_id AND p.deleted_at IS NULL
  WHERE (p_location_id IS NULL AND sl.location_type <> 'defectueux')
     OR spl.location_id = p_location_id
$$;


--
-- Name: FUNCTION valeur_stock_au_cout(p_location_id integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.valeur_stock_au_cout(p_location_id integer) IS 'Valeur du stock au coût moyen (CMP) : emplacements actifs, produits non supprimés ; un seul emplacement si donné (lot 15-A). Sans emplacement, la valeur vendable : hors « Défectueux » (lot 05-C/2, voir valeur_stock_defectueux()).';


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: acompte_applications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.acompte_applications (
    id integer NOT NULL,
    acompte_id integer NOT NULL,
    facture_id integer NOT NULL,
    paiement_id integer,
    montant numeric(15,2) NOT NULL,
    date_application timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    cree_par integer,
    notes text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT acompte_applications_montant_check CHECK ((montant > (0)::numeric))
);


--
-- Name: acompte_applications_fournisseur; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.acompte_applications_fournisseur (
    id integer NOT NULL,
    acompte_id integer NOT NULL,
    facture_id integer NOT NULL,
    paiement_id integer,
    montant numeric(15,2) NOT NULL,
    date_application timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    cree_par integer,
    notes text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT acompte_applications_fournisseur_montant_check CHECK ((montant > (0)::numeric))
);


--
-- Name: acompte_applications_fournisseur_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.acompte_applications_fournisseur_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: acompte_applications_fournisseur_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.acompte_applications_fournisseur_id_seq OWNED BY public.acompte_applications_fournisseur.id;


--
-- Name: acompte_applications_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.acompte_applications_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: acompte_applications_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.acompte_applications_id_seq OWNED BY public.acompte_applications.id;


--
-- Name: acomptes_clients; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.acomptes_clients (
    id integer NOT NULL,
    tiers_id integer NOT NULL,
    montant numeric(15,2) NOT NULL,
    methode_paiement character varying(50),
    date_acompte timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    statut character varying(30) DEFAULT 'disponible'::character varying,
    facture_id_applique integer,
    date_utilisation timestamp without time zone,
    notes text,
    cree_par integer,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    magasin_id integer,
    session_caisse_id integer,
    mouvement_caisse_id integer,
    montant_restant numeric(15,2) NOT NULL,
    idempotency_key character varying(80),
    reference_number character varying(100),
    rembourse_par_user_id integer,
    date_remboursement timestamp without time zone,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    deleted_at timestamp without time zone,
    montant_rembourse numeric(15,2) DEFAULT 0 NOT NULL,
    avoir_id integer,
    CONSTRAINT acomptes_clients_methode_paiement_check CHECK (((methode_paiement)::text = ANY (ARRAY[('espece'::character varying)::text, ('carte'::character varying)::text, ('cheque'::character varying)::text, ('virement'::character varying)::text, ('mobile_money'::character varying)::text, ('orange_money'::character varying)::text, ('mtn_money'::character varying)::text, ('wave'::character varying)::text, ('moov_money'::character varying)::text, ('compensation'::character varying)::text]))),
    CONSTRAINT acomptes_clients_statut_check CHECK (((statut)::text = ANY (ARRAY[('disponible'::character varying)::text, ('partiellement_utilise'::character varying)::text, ('utilise'::character varying)::text, ('rembourse'::character varying)::text]))),
    CONSTRAINT chk_acompte_client_rembourse CHECK (((montant_rembourse >= (0)::numeric) AND (montant_rembourse <= montant))),
    CONSTRAINT chk_acomptes_clients_montant_pos CHECK ((montant > (0)::numeric))
);


--
-- Name: TABLE acomptes_clients; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.acomptes_clients IS 'Advance payments received from client-role tiers';


--
-- Name: COLUMN acomptes_clients.magasin_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.acomptes_clients.magasin_id IS 'Store where this advance was received - required for cash transactions';


--
-- Name: acomptes_clients_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.acomptes_clients_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: acomptes_clients_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.acomptes_clients_id_seq OWNED BY public.acomptes_clients.id;


--
-- Name: acomptes_fournisseur; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.acomptes_fournisseur (
    id integer NOT NULL,
    tiers_id integer NOT NULL,
    montant numeric(15,2) NOT NULL,
    methode_paiement character varying(50),
    date_acompte timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    statut character varying(30) DEFAULT 'disponible'::character varying,
    facture_id_applique integer,
    date_utilisation timestamp without time zone,
    notes text,
    cree_par integer,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    magasin_id integer,
    session_caisse_id integer,
    mouvement_caisse_id integer,
    montant_restant numeric(15,2) NOT NULL,
    idempotency_key character varying(80),
    reference_number character varying(100),
    rembourse_par_user_id integer,
    date_remboursement timestamp without time zone,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    deleted_at timestamp without time zone,
    montant_rembourse numeric(15,2) DEFAULT 0 NOT NULL,
    CONSTRAINT acomptes_fournisseur_methode_paiement_check CHECK (((methode_paiement)::text = ANY (ARRAY[('espece'::character varying)::text, ('carte'::character varying)::text, ('cheque'::character varying)::text, ('virement'::character varying)::text, ('mobile_money'::character varying)::text, ('orange_money'::character varying)::text, ('mtn_money'::character varying)::text, ('wave'::character varying)::text, ('moov_money'::character varying)::text, ('compensation'::character varying)::text]))),
    CONSTRAINT acomptes_fournisseur_statut_check CHECK (((statut)::text = ANY (ARRAY[('disponible'::character varying)::text, ('partiellement_utilise'::character varying)::text, ('utilise'::character varying)::text, ('rembourse'::character varying)::text]))),
    CONSTRAINT chk_acompte_fourn_rembourse CHECK (((montant_rembourse >= (0)::numeric) AND (montant_rembourse <= montant))),
    CONSTRAINT chk_acomptes_fournisseur_montant_pos CHECK ((montant > (0)::numeric))
);


--
-- Name: TABLE acomptes_fournisseur; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.acomptes_fournisseur IS 'Advance payments made to supplier-role tiers';


--
-- Name: COLUMN acomptes_fournisseur.session_caisse_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.acomptes_fournisseur.session_caisse_id IS 'Session caisse open at time of cash acompte creation.';


--
-- Name: COLUMN acomptes_fournisseur.mouvement_caisse_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.acomptes_fournisseur.mouvement_caisse_id IS 'Link to mouvements_caisse row created when acompte paid in cash. NULL for non-cash methods.';


--
-- Name: acomptes_fournisseur_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.acomptes_fournisseur_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: acomptes_fournisseur_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.acomptes_fournisseur_id_seq OWNED BY public.acomptes_fournisseur.id;


--
-- Name: attachments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.attachments (
    id integer NOT NULL,
    entity_type character varying(50) NOT NULL,
    entity_id integer NOT NULL,
    filename character varying(255) NOT NULL,
    mime_type character varying(120) NOT NULL,
    taille integer NOT NULL,
    contenu bytea NOT NULL,
    cree_par integer,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: attachments_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.attachments_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: attachments_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.attachments_id_seq OWNED BY public.attachments.id;


--
-- Name: audit_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.audit_log (
    id integer NOT NULL,
    action character varying(50) NOT NULL,
    table_name character varying(100) NOT NULL,
    record_id integer,
    old_values jsonb,
    new_values jsonb,
    ip_address character varying(45),
    user_agent text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    user_id integer,
    document_numero character varying(50),
    montant numeric(15,2),
    motif text,
    magasin_id integer,
    source character varying(10) DEFAULT 'ecran'::character varying,
    CONSTRAINT audit_log_source_check CHECK (source IN ('ecran', 'api', 'systeme'))
);


--
-- Name: TABLE audit_log; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.audit_log IS 'Journal d''audit en ajout seul (119) : UPDATE, DELETE et TRUNCATE refusés par trigger';


--
-- Name: audit_log_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.audit_log_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: audit_log_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.audit_log_id_seq OWNED BY public.audit_log.id;


--
-- Name: avoir_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.avoir_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: bl_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.bl_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: bon_livraison_lignes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bon_livraison_lignes (
    id integer NOT NULL,
    bl_id integer NOT NULL,
    produit_id integer,
    description character varying(255),
    quantite_commandee integer DEFAULT 1 NOT NULL,
    quantite_livree integer DEFAULT 1 NOT NULL,
    prix_unitaire numeric(15,2) NOT NULL,
    total_ligne numeric(15,2) NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT bon_livraison_lignes_quantite_commandee_check CHECK ((quantite_commandee > 0)),
    CONSTRAINT bon_livraison_lignes_quantite_livree_check CHECK ((quantite_livree >= 0))
);


--
-- Name: bon_livraison_lignes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.bon_livraison_lignes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: bon_livraison_lignes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.bon_livraison_lignes_id_seq OWNED BY public.bon_livraison_lignes.id;


--
-- Name: bons_livraison; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bons_livraison (
    id integer NOT NULL,
    numero_bl character varying(50) NOT NULL,
    tiers_id integer NOT NULL,
    devis_id integer,
    date_bl date DEFAULT CURRENT_DATE NOT NULL,
    statut character varying(20) DEFAULT 'brouillon'::character varying,
    facture_id integer,
    sous_total numeric(15,2) DEFAULT 0.00 NOT NULL,
    tva numeric(15,2) DEFAULT 0.00 NOT NULL,
    total numeric(15,2) DEFAULT 0.00 NOT NULL,
    notes text,
    adresse_livraison text,
    date_livraison_prevue date,
    location_id integer,
    cree_par integer,
    deleted_at timestamp without time zone,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT bons_livraison_statut_check CHECK (((statut)::text = ANY (ARRAY[('brouillon'::character varying)::text, ('valide'::character varying)::text, ('livre'::character varying)::text, ('facture'::character varying)::text, ('annule'::character varying)::text])))
);


--
-- Name: bons_livraison_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.bons_livraison_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: bons_livraison_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.bons_livraison_id_seq OWNED BY public.bons_livraison.id;


--
-- Name: camion_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.camion_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: categories_depenses; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.categories_depenses (
    id integer NOT NULL,
    code character varying(20) NOT NULL,
    nom character varying(100) NOT NULL,
    description text,
    compte_comptable_id integer,
    actif boolean DEFAULT true,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: categories_depenses_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.categories_depenses_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: categories_depenses_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.categories_depenses_id_seq OWNED BY public.categories_depenses.id;


--
-- Name: code_barre_interne_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.code_barre_interne_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: SEQUENCE code_barre_interne_seq; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON SEQUENCE public.code_barre_interne_seq IS 'Numéros des EAN-13 internes (préfixe 20) attribués aux produits sans code-barres.';


--
-- Name: commande_lignes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.commande_lignes (
    id integer NOT NULL,
    commande_id integer NOT NULL,
    produit_id integer NOT NULL,
    quantite integer DEFAULT 1 NOT NULL,
    prix_unitaire numeric(15,2) NOT NULL,
    total_ligne numeric(15,2) NOT NULL,
    CONSTRAINT chk_commande_lignes_qte_pos CHECK ((quantite > 0))
);


--
-- Name: commande_lignes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.commande_lignes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: commande_lignes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.commande_lignes_id_seq OWNED BY public.commande_lignes.id;


--
-- Name: commande_numero_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.commande_numero_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: commandes_fournisseur; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.commandes_fournisseur (
    id integer NOT NULL,
    tiers_id integer NOT NULL,
    numero_commande character varying(50) NOT NULL,
    date_commande timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    date_livraison_prevue date,
    date_livraison_reelle date,
    statut character varying(20) DEFAULT 'en_attente'::character varying,
    sous_total numeric(15,2) DEFAULT 0.00,
    notes text,
    deleted_at timestamp without time zone,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT commandes_fournisseur_statut_check CHECK (((statut)::text = ANY (ARRAY[('en_attente'::character varying)::text, ('validee'::character varying)::text, ('expediee'::character varying)::text, ('livree'::character varying)::text, ('annulee'::character varying)::text])))
);


--
-- Name: commandes_fournisseur_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.commandes_fournisseur_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: commandes_fournisseur_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.commandes_fournisseur_id_seq OWNED BY public.commandes_fournisseur.id;


--
-- Name: commissions_ventes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.commissions_ventes (
    id integer NOT NULL,
    employe_id integer NOT NULL,
    facture_id integer NOT NULL,
    montant_vente numeric(15,2) NOT NULL,
    taux_commission numeric(5,2) NOT NULL,
    montant_commission numeric(15,2) NOT NULL,
    date_vente date NOT NULL,
    statut character varying(20) DEFAULT 'en_attente'::character varying,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT commissions_ventes_statut_check CHECK (((statut)::text = ANY ((ARRAY['en_attente'::character varying, 'validee'::character varying, 'payee'::character varying])::text[])))
);


--
-- Name: commissions_ventes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.commissions_ventes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: commissions_ventes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.commissions_ventes_id_seq OWNED BY public.commissions_ventes.id;


--
-- Name: company_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.company_settings (
    id integer DEFAULT 1 NOT NULL,
    nom character varying(100) DEFAULT 'Mon entreprise'::character varying NOT NULL,
    adresse text DEFAULT ''::text,
    telephone character varying(50) DEFAULT ''::character varying,
    email character varying(100) DEFAULT ''::character varying,
    site_web character varying(100) DEFAULT ''::character varying,
    nif character varying(50) DEFAULT ''::character varying,
    rc character varying(50) DEFAULT ''::character varying,
    ai character varying(50) DEFAULT ''::character varying,
    cb character varying(100) DEFAULT ''::character varying,
    devise character varying(10) DEFAULT 'FCFA'::character varying,
    logo_url text DEFAULT '/logo.png'::text,
    taux_conversion numeric(10,4) DEFAULT 1.0000,
    modules_desactives jsonb DEFAULT '[]'::jsonb NOT NULL,
    type_activite character varying(30) DEFAULT 'general'::character varying NOT NULL,
    ticket_message text,
    mode_demo boolean DEFAULT false NOT NULL,
    plafond_sortie_caisse numeric(15,2) DEFAULT 25000 NOT NULL,
    CONSTRAINT company_settings_modules_desactives_is_array CHECK ((jsonb_typeof(modules_desactives) = 'array'::text)),
    CONSTRAINT company_settings_plafond_sortie_caisse_check CHECK ((plafond_sortie_caisse >= (0)::numeric)),
    CONSTRAINT company_settings_ticket_message_length CHECK (((ticket_message IS NULL) OR (char_length(ticket_message) <= 300))),
    CONSTRAINT company_settings_type_activite_check CHECK (((type_activite)::text = ANY ((ARRAY['general'::character varying, 'informatique'::character varying, 'habillement'::character varying, 'libre_service'::character varying])::text[]))),
    CONSTRAINT one_row CHECK ((id = 1))
);


--
-- Name: COLUMN company_settings.modules_desactives; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.company_settings.modules_desactives IS 'Clés des modules masqués dans l''interface (liste d''exclusion). [] = tout actif.';


--
-- Name: COLUMN company_settings.type_activite; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.company_settings.type_activite IS 'Métier du client : general, informatique, habillement, libre_service. Préréglage des modules et écran de vente.';


--
-- Name: COLUMN company_settings.ticket_message; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.company_settings.ticket_message IS 'Message imprimé en bas du ticket de caisse 80 mm. NULL = aucun.';


--
-- Name: COLUMN company_settings.mode_demo; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.company_settings.mode_demo IS 'Base de démonstration : seule une base marquée peut être vidée par seed-hitek-demo.mjs (lot 28-G1).';


--
-- Name: compensations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.compensations (
    id integer NOT NULL,
    tiers_id integer NOT NULL,
    date_compensation date DEFAULT CURRENT_DATE NOT NULL,
    montant numeric(15,2) NOT NULL,
    factures_client_ids integer[] DEFAULT '{}'::integer[] NOT NULL,
    factures_fournisseur_ids integer[] DEFAULT '{}'::integer[] NOT NULL,
    ecriture_id integer,
    notes text,
    statut character varying(20) DEFAULT 'valide'::character varying,
    cree_par integer,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT compensations_montant_check CHECK ((montant > (0)::numeric)),
    CONSTRAINT compensations_statut_check CHECK (((statut)::text = ANY (ARRAY[('valide'::character varying)::text, ('annule'::character varying)::text])))
);


--
-- Name: TABLE compensations; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.compensations IS 'Netting operations: extinguishes min(créance_client, dette_fourn) with OD journal entry 401↔411';


--
-- Name: compensations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.compensations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: compensations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.compensations_id_seq OWNED BY public.compensations.id;


--
-- Name: compte_client_lignes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.compte_client_lignes (
    id integer NOT NULL,
    tiers_id integer NOT NULL,
    date_operation timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    type_operation character varying(50) NOT NULL,
    document_id integer,
    document_numero character varying(100),
    montant_debit numeric(15,2) DEFAULT 0.00,
    montant_credit numeric(15,2) DEFAULT 0.00,
    solde_avant numeric(15,2) DEFAULT 0.00,
    solde_apres numeric(15,2) DEFAULT 0.00,
    notes text,
    cree_par integer,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT compte_client_lignes_type_operation_check CHECK (((type_operation)::text = ANY (ARRAY[('facture'::character varying)::text, ('paiement'::character varying)::text, ('acompte'::character varying)::text, ('avoir'::character varying)::text, ('remise'::character varying)::text, ('ajustement'::character varying)::text, ('compensation'::character varying)::text])))
);


--
-- Name: TABLE compte_client_lignes; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.compte_client_lignes IS 'Client-side ledger. debit=tiers owes us, credit=tiers paid/credited';


--
-- Name: compte_client_lignes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.compte_client_lignes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: compte_client_lignes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.compte_client_lignes_id_seq OWNED BY public.compte_client_lignes.id;


--
-- Name: compte_fournisseur_lignes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.compte_fournisseur_lignes (
    id integer NOT NULL,
    tiers_id integer NOT NULL,
    type_operation character varying(30) NOT NULL,
    document_id integer,
    document_numero character varying(100),
    montant_debit numeric(15,2) DEFAULT 0.00 NOT NULL,
    montant_credit numeric(15,2) DEFAULT 0.00 NOT NULL,
    notes text,
    cree_par integer,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT compte_fournisseur_lignes_type_operation_check CHECK (((type_operation)::text = ANY (ARRAY[('facture'::character varying)::text, ('paiement'::character varying)::text, ('avoir'::character varying)::text, ('ajustement'::character varying)::text, ('compensation'::character varying)::text, ('acompte'::character varying)::text])))
);


--
-- Name: TABLE compte_fournisseur_lignes; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.compte_fournisseur_lignes IS 'Supplier-side ledger. debit=we paid (reduces AP), credit=new invoice received (increases AP)';


--
-- Name: compte_fournisseur_lignes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.compte_fournisseur_lignes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: compte_fournisseur_lignes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.compte_fournisseur_lignes_id_seq OWNED BY public.compte_fournisseur_lignes.id;


--
-- Name: crm_interactions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_interactions (
    id integer NOT NULL,
    tiers_id integer NOT NULL,
    type character varying(50) DEFAULT 'appel'::character varying NOT NULL,
    sujet character varying(200) NOT NULL,
    description text,
    date_interaction timestamp with time zone DEFAULT now() NOT NULL,
    date_rappel timestamp with time zone,
    rappel_fait boolean DEFAULT false,
    statut character varying(20) DEFAULT 'termine'::character varying NOT NULL,
    priorite character varying(20) DEFAULT 'normale'::character varying,
    cree_par integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: crm_interactions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.crm_interactions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: crm_interactions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.crm_interactions_id_seq OWNED BY public.crm_interactions.id;


--
-- Name: crm_taches; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_taches (
    id integer NOT NULL,
    tiers_id integer,
    titre character varying(200) NOT NULL,
    description text,
    priorite character varying(20) DEFAULT 'normale'::character varying,
    statut character varying(20) DEFAULT 'a_faire'::character varying,
    date_echeance date,
    assigne_a integer,
    cree_par integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: crm_taches_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.crm_taches_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: crm_taches_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.crm_taches_id_seq OWNED BY public.crm_taches.id;


--
-- Name: demande_reappro_numero_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.demande_reappro_numero_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: demandes_reapprovisionnement; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.demandes_reapprovisionnement (
    id integer NOT NULL,
    numero character varying(50) NOT NULL,
    magasin_id integer NOT NULL,
    depot_id integer NOT NULL,
    statut character varying(30) DEFAULT 'brouillon'::character varying NOT NULL,
    created_by_user_id integer,
    decided_by_user_id integer,
    executed_by_user_id integer,
    closed_by_user_id integer,
    date_creation timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    date_envoi timestamp without time zone,
    date_decision timestamp without time zone,
    date_execution timestamp without time zone,
    date_livraison timestamp without time zone,
    date_cloture timestamp without time zone,
    motif text,
    raison_refus text,
    transfert_id integer,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT demandes_reapprovisionnement_check CHECK ((magasin_id <> depot_id)),
    CONSTRAINT demandes_reapprovisionnement_statut_check CHECK (((statut)::text = ANY (ARRAY[('brouillon'::character varying)::text, ('envoyee'::character varying)::text, ('approuvee'::character varying)::text, ('partiellement_approuvee'::character varying)::text, ('refusee'::character varying)::text, ('en_cours'::character varying)::text, ('livree'::character varying)::text, ('cloturee'::character varying)::text])))
);


--
-- Name: TABLE demandes_reapprovisionnement; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.demandes_reapprovisionnement IS 'Stock replenishment requests from magasin to depot with full state machine';


--
-- Name: COLUMN demandes_reapprovisionnement.statut; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.demandes_reapprovisionnement.statut IS 'State machine: brouillon→envoyee→[approuvee|partiellement_approuvee|refusee]→en_cours→livree→cloturee';


--
-- Name: demandes_reapprovisionnement_history; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.demandes_reapprovisionnement_history (
    id integer NOT NULL,
    demande_id integer NOT NULL,
    from_statut character varying(30),
    to_statut character varying(30) NOT NULL,
    user_id integer,
    "timestamp" timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    payload jsonb,
    ip_address character varying(45),
    user_agent text
);


--
-- Name: TABLE demandes_reapprovisionnement_history; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.demandes_reapprovisionnement_history IS 'Append-only audit log of all state transitions on demandes';


--
-- Name: demandes_reapprovisionnement_history_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.demandes_reapprovisionnement_history_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: demandes_reapprovisionnement_history_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.demandes_reapprovisionnement_history_id_seq OWNED BY public.demandes_reapprovisionnement_history.id;


--
-- Name: demandes_reapprovisionnement_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.demandes_reapprovisionnement_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: demandes_reapprovisionnement_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.demandes_reapprovisionnement_id_seq OWNED BY public.demandes_reapprovisionnement.id;


--
-- Name: demandes_reapprovisionnement_lignes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.demandes_reapprovisionnement_lignes (
    id integer NOT NULL,
    demande_id integer NOT NULL,
    produit_id integer NOT NULL,
    quantite_demandee integer NOT NULL,
    quantite_approuvee integer,
    quantite_livree integer,
    notes text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT demandes_reapprovisionnement_lignes_quantite_demandee_check CHECK ((quantite_demandee > 0))
);


--
-- Name: TABLE demandes_reapprovisionnement_lignes; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.demandes_reapprovisionnement_lignes IS 'Line items for replenishment requests with requested/approved/delivered quantities';


--
-- Name: demandes_reapprovisionnement_lignes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.demandes_reapprovisionnement_lignes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: demandes_reapprovisionnement_lignes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.demandes_reapprovisionnement_lignes_id_seq OWNED BY public.demandes_reapprovisionnement_lignes.id;


--
-- Name: depense_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.depense_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: depenses; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.depenses (
    id integer NOT NULL,
    numero_depense character varying(50) NOT NULL,
    location_id integer,
    session_caisse_id integer,
    categorie_id integer NOT NULL,
    tiers_id integer,
    montant numeric(15,2) NOT NULL,
    methode_paiement character varying(50),
    date_depense date DEFAULT CURRENT_DATE NOT NULL,
    description text NOT NULL,
    justificatif_url character varying(500),
    cree_par integer,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    magasin_id integer,
    mouvement_caisse_id integer,
    beneficiaire_libre character varying(255),
    deleted_at timestamp without time zone,
    cle_saisie character varying(80),
    empreinte_saisie character varying(64),
    CONSTRAINT depenses_methode_paiement_check CHECK (((methode_paiement)::text = ANY (ARRAY[('espece'::character varying)::text, ('carte'::character varying)::text, ('cheque'::character varying)::text, ('virement'::character varying)::text, ('mobile_money'::character varying)::text, ('orange_money'::character varying)::text, ('mtn_money'::character varying)::text, ('wave'::character varying)::text, ('moov_money'::character varying)::text]))),
    CONSTRAINT depenses_montant_check CHECK ((montant > (0)::numeric))
);


--
-- Name: TABLE depenses; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.depenses IS 'Store/warehouse expenses tracking';


--
-- Name: COLUMN depenses.location_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.depenses.location_id IS 'Location where expense occurred';


--
-- Name: COLUMN depenses.session_caisse_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.depenses.session_caisse_id IS 'Linked cash session if paid from caisse';


--
-- Name: COLUMN depenses.magasin_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.depenses.magasin_id IS 'Store where this expense occurred - required, replaces location_id for cash operations';


--
-- Name: COLUMN depenses.mouvement_caisse_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.depenses.mouvement_caisse_id IS 'Link to cash movement - auto-filled for cash payments';


--
-- Name: COLUMN depenses.beneficiaire_libre; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.depenses.beneficiaire_libre IS 'Free-text beneficiary when no supplier linked';


--
-- Name: COLUMN depenses.deleted_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.depenses.deleted_at IS 'Soft delete marker. NULL = active. Filtered out in DepenseServiceV2.getAll.';


--
-- Name: depenses_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.depenses_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: depenses_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.depenses_id_seq OWNED BY public.depenses.id;


--
-- Name: devis; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.devis (
    id integer NOT NULL,
    numero_devis character varying(50) NOT NULL,
    tiers_id integer NOT NULL,
    date_devis date DEFAULT CURRENT_DATE NOT NULL,
    date_validite date,
    statut character varying(20) DEFAULT 'brouillon'::character varying,
    sous_total numeric(15,2) DEFAULT 0.00 NOT NULL,
    remise_globale numeric(15,2) DEFAULT 0.00,
    remise_globale_pct numeric(5,2) DEFAULT 0.00,
    tva numeric(15,2) DEFAULT 0.00 NOT NULL,
    total numeric(15,2) DEFAULT 0.00 NOT NULL,
    total_ht numeric(15,2),
    total_ttc numeric(15,2),
    notes text,
    conditions text,
    location_id integer,
    facture_id integer,
    cree_par integer,
    deleted_at timestamp without time zone,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT devis_statut_check CHECK (((statut)::text = ANY (ARRAY[('brouillon'::character varying)::text, ('envoye'::character varying)::text, ('accepte'::character varying)::text, ('refuse'::character varying)::text, ('annule'::character varying)::text, ('converti'::character varying)::text])))
);


--
-- Name: devis_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.devis_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: devis_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.devis_id_seq OWNED BY public.devis.id;


--
-- Name: devis_lignes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.devis_lignes (
    id integer NOT NULL,
    devis_id integer NOT NULL,
    produit_id integer,
    description character varying(255),
    quantite integer DEFAULT 1 NOT NULL,
    prix_unitaire numeric(15,2) NOT NULL,
    remise_pct numeric(5,2) DEFAULT 0.00,
    remise_montant numeric(15,2) DEFAULT 0.00,
    total_ligne numeric(15,2) NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT devis_lignes_quantite_check CHECK ((quantite > 0))
);


--
-- Name: devis_lignes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.devis_lignes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: devis_lignes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.devis_lignes_id_seq OWNED BY public.devis_lignes.id;


--
-- Name: devis_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.devis_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: document_lignes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.document_lignes (
    id integer NOT NULL,
    document_type character varying(20) NOT NULL,
    document_id integer NOT NULL,
    produit_id integer,
    description character varying(255),
    quantite integer DEFAULT 1 NOT NULL,
    quantite_livree integer,
    prix_unitaire numeric(15,2) NOT NULL,
    remise_pct numeric(5,2) DEFAULT 0,
    remise_montant numeric(15,2) DEFAULT 0,
    total_ligne numeric(15,2) NOT NULL,
    parent_ligne_id integer,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    prix_achat_unitaire numeric(15,2) DEFAULT 0.00,
    CONSTRAINT chk_document_lignes_prix_pos CHECK ((prix_unitaire >= (0)::numeric)),
    CONSTRAINT document_lignes_document_type_check CHECK (((document_type)::text = ANY (ARRAY[('facture'::character varying)::text, ('devis'::character varying)::text, ('bl'::character varying)::text, ('avoir'::character varying)::text]))),
    CONSTRAINT document_lignes_quantite_check CHECK ((quantite > 0))
);


--
-- Name: document_lignes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.document_lignes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: document_lignes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.document_lignes_id_seq OWNED BY public.document_lignes.id;


--
-- Name: ecritures_comptables; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ecritures_comptables (
    id integer NOT NULL,
    numero_piece character varying(50),
    date_ecriture timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    journal character varying(20) NOT NULL,
    piece_id integer,
    piece_type character varying(50),
    ligne_numero integer,
    compte_id integer,
    debit numeric(15,2) DEFAULT 0 NOT NULL,
    credit numeric(15,2) DEFAULT 0 NOT NULL,
    libelle text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    compte_numero character varying(8),
    tiers_id integer,
    reference_type character varying(50),
    reference_id integer,
    cree_par integer,
    date_saisie timestamp with time zone DEFAULT now(),
    a_lettrer boolean DEFAULT false,
    lettrage character varying(50),
    CONSTRAINT chk_ecritures_single_side CHECK ((NOT ((debit > (0)::numeric) AND (credit > (0)::numeric)))),
    CONSTRAINT ecritures_comptables_credit_check CHECK ((credit >= (0)::numeric)),
    CONSTRAINT ecritures_comptables_debit_check CHECK ((debit >= (0)::numeric)),
    CONSTRAINT ecritures_comptables_journal_check CHECK (((journal)::text = ANY (ARRAY[('ACHATS'::character varying)::text, ('VENTES'::character varying)::text, ('TRESORERIE'::character varying)::text, ('OD'::character varying)::text])))
);


--
-- Name: ecritures_comptables_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.ecritures_comptables_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: ecritures_comptables_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.ecritures_comptables_id_seq OWNED BY public.ecritures_comptables.id;


--
-- Name: employes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.employes (
    id integer NOT NULL,
    utilisateur_id integer,
    matricule character varying(50) NOT NULL,
    nom_complet character varying(255) NOT NULL,
    poste character varying(100),
    departement character varying(100),
    date_embauche date NOT NULL,
    date_naissance date,
    telephone character varying(20),
    email character varying(255),
    adresse text,
    salaire_base numeric(15,2),
    commission_taux numeric(5,2) DEFAULT 0.00,
    actif boolean DEFAULT true,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: employes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.employes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: employes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.employes_id_seq OWNED BY public.employes.id;


--
-- Name: facture_avoir_lignes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.facture_avoir_lignes (
    id integer NOT NULL,
    avoir_id integer NOT NULL,
    produit_id integer,
    description character varying(255),
    quantite integer DEFAULT 1 NOT NULL,
    prix_unitaire numeric(15,2) NOT NULL,
    total_ligne numeric(15,2) NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: facture_avoir_lignes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.facture_avoir_lignes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: facture_avoir_lignes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.facture_avoir_lignes_id_seq OWNED BY public.facture_avoir_lignes.id;


--
-- Name: facture_fournisseur_lignes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.facture_fournisseur_lignes (
    id integer NOT NULL,
    facture_id integer NOT NULL,
    produit_id integer,
    description character varying(255),
    quantite integer DEFAULT 1 NOT NULL,
    prix_unitaire numeric(15,2) NOT NULL,
    tva_taux numeric(5,2) DEFAULT 0.00,
    total_ligne numeric(15,2) NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: facture_fournisseur_lignes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.facture_fournisseur_lignes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: facture_fournisseur_lignes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.facture_fournisseur_lignes_id_seq OWNED BY public.facture_fournisseur_lignes.id;


--
-- Name: facture_fournisseur_numero_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.facture_fournisseur_numero_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: facture_numero_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.facture_numero_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: factures; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.factures (
    id integer NOT NULL,
    numero_facture character varying(50) NOT NULL,
    tiers_id integer NOT NULL,
    devis_id integer,
    bl_id integer,
    date_facture timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    date_echeance date,
    delai_paiement character varying(50),
    sous_total numeric(15,2) DEFAULT 0.00 NOT NULL,
    tva numeric(15,2) DEFAULT 0.00 NOT NULL,
    total numeric(15,2) DEFAULT 0.00 NOT NULL,
    total_ht numeric(15,2),
    total_ttc numeric(15,2),
    montant_paye numeric(15,2) DEFAULT 0.00 NOT NULL,
    remaining_due numeric(15,2) DEFAULT 0.00 NOT NULL,
    statut character varying(20) DEFAULT 'en_attente'::character varying,
    type_facture character varying(20) DEFAULT 'standard'::character varying,
    hors_taxe boolean DEFAULT false,
    exoneration_raison character varying(100),
    notes text,
    location_id integer,
    allocation_version integer DEFAULT 1,
    deleted_at timestamp without time zone,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    cree_par integer,
    modifie_par integer,
    remise_globale numeric(15,2) DEFAULT 0.00,
    remise_globale_pct numeric(5,2) DEFAULT 0.00,
    magasin_id integer,
    cle_vente character varying(80),
    empreinte_vente character varying(64),
    especes_recues numeric(15,2),
    monnaie_rendue numeric(15,2),
    CONSTRAINT factures_statut_check CHECK (((statut)::text = ANY (ARRAY[('payee'::character varying)::text, ('partielle'::character varying)::text, ('en_attente'::character varying)::text, ('annulee'::character varying)::text]))),
    CONSTRAINT factures_tva_zero CHECK ((tva = (0)::numeric)),
    CONSTRAINT factures_type_facture_check CHECK (((type_facture)::text = ANY (ARRAY[('standard'::character varying)::text, ('avoir'::character varying)::text, ('echange'::character varying)::text])))
);


--
-- Name: factures_avoir; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.factures_avoir (
    id integer NOT NULL,
    numero_avoir character varying(50) NOT NULL,
    tiers_id integer NOT NULL,
    facture_origine_id integer,
    retour_id integer,
    date_avoir date DEFAULT CURRENT_DATE NOT NULL,
    sous_total numeric(15,2) DEFAULT 0.00 NOT NULL,
    tva numeric(15,2) DEFAULT 0.00 NOT NULL,
    total numeric(15,2) DEFAULT 0.00 NOT NULL,
    total_ht numeric(15,2),
    total_ttc numeric(15,2),
    statut character varying(20) DEFAULT 'brouillon'::character varying,
    avoir_type character varying(20) DEFAULT 'retour'::character varying,
    notes text,
    location_id integer,
    cree_par integer,
    deleted_at timestamp without time zone,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    facture_appliquee_id integer,
    montant_impute numeric(15,2) DEFAULT 0 NOT NULL,
    montant_rembourse numeric(15,2) DEFAULT 0 NOT NULL,
    CONSTRAINT factures_avoir_avoir_type_check CHECK (((avoir_type)::text = ANY (ARRAY[('retour'::character varying)::text, ('echange'::character varying)::text, ('remise_commerciale'::character varying)::text, ('erreur'::character varying)::text]))),
    CONSTRAINT factures_avoir_statut_check CHECK (((statut)::text = ANY (ARRAY[('brouillon'::character varying)::text, ('valide'::character varying)::text, ('annule'::character varying)::text, ('utilise'::character varying)::text])))
);


--
-- Name: factures_avoir_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.factures_avoir_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: factures_avoir_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.factures_avoir_id_seq OWNED BY public.factures_avoir.id;


--
-- Name: factures_fournisseur; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.factures_fournisseur (
    id integer NOT NULL,
    tiers_id integer NOT NULL,
    reception_id integer,
    numero_facture_fournisseur character varying(100) NOT NULL,
    numero_facture_interne character varying(50) NOT NULL,
    date_facture date NOT NULL,
    date_echeance date,
    sous_total numeric(15,2) DEFAULT 0.00 NOT NULL,
    tva numeric(15,2) DEFAULT 0.00 NOT NULL,
    total numeric(15,2) DEFAULT 0.00 NOT NULL,
    montant_paye numeric(15,2) DEFAULT 0.00 NOT NULL,
    reste_due numeric(15,2) DEFAULT 0.00 NOT NULL,
    statut character varying(20) DEFAULT 'en_attente'::character varying,
    condition_paiement character varying(50),
    notes text,
    cree_par integer,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    commande_id integer,
    CONSTRAINT factures_fournisseur_statut_check CHECK (((statut)::text = ANY (ARRAY[('en_attente'::character varying)::text, ('validee'::character varying)::text, ('partiellement_payee'::character varying)::text, ('payee'::character varying)::text, ('annulee'::character varying)::text])))
);


--
-- Name: factures_fournisseur_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.factures_fournisseur_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: factures_fournisseur_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.factures_fournisseur_id_seq OWNED BY public.factures_fournisseur.id;


--
-- Name: factures_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.factures_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: factures_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.factures_id_seq OWNED BY public.factures.id;


--
-- Name: internal_request_numero_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.internal_request_numero_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: inventaire_lignes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.inventaire_lignes (
    id integer NOT NULL,
    inventaire_id integer NOT NULL,
    produit_id integer NOT NULL,
    quantite_theorique integer DEFAULT 0 NOT NULL,
    quantite_comptee integer,
    cmp numeric(15,2) DEFAULT 0 NOT NULL,
    compte_par integer,
    compte_le timestamp without time zone,
    ecart_applique integer,
    mouvement_id integer,
    CONSTRAINT inventaire_lignes_quantite_comptee_check CHECK (((quantite_comptee IS NULL) OR (quantite_comptee >= 0)))
);


--
-- Name: COLUMN inventaire_lignes.quantite_theorique; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.inventaire_lignes.quantite_theorique IS 'Stock du système au moment du comptage de la ligne (à l''ouverture tant qu''elle n''est pas comptée).';


--
-- Name: COLUMN inventaire_lignes.ecart_applique; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.inventaire_lignes.ecart_applique IS 'Delta réellement passé en mouvement de stock à la validation (NULL : ligne non ajustée).';


--
-- Name: inventaire_lignes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.inventaire_lignes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: inventaire_lignes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.inventaire_lignes_id_seq OWNED BY public.inventaire_lignes.id;


--
-- Name: inventaire_numero_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.inventaire_numero_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: inventaires; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.inventaires (
    id integer NOT NULL,
    numero character varying(30) NOT NULL,
    location_id integer NOT NULL,
    statut character varying(20) DEFAULT 'en_cours'::character varying NOT NULL,
    categorie character varying(100),
    comptage_aveugle boolean DEFAULT true NOT NULL,
    notes text,
    cree_par integer,
    valide_par integer,
    date_validation timestamp without time zone,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT inventaires_statut_check CHECK (((statut)::text = ANY ((ARRAY['en_cours'::character varying, 'valide'::character varying, 'annule'::character varying])::text[])))
);


--
-- Name: TABLE inventaires; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.inventaires IS 'Sessions d''inventaire physique : un comptage par emplacement, ajusté en une transaction à la validation.';


--
-- Name: inventaires_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.inventaires_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: inventaires_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.inventaires_id_seq OWNED BY public.inventaires.id;


--
-- Name: magasins; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.magasins (
    id integer NOT NULL,
    location_id integer,
    code character varying(20) NOT NULL,
    nom character varying(100) NOT NULL,
    adresse text,
    telephone character varying(50),
    actif boolean DEFAULT true,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: TABLE magasins; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.magasins IS 'Store locations for cash register management - separate from stock_locations for cash concerns';


--
-- Name: COLUMN magasins.location_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.magasins.location_id IS 'Link to stock_locations for stock management integration';


--
-- Name: magasins_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.magasins_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: magasins_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.magasins_id_seq OWNED BY public.magasins.id;


--
-- Name: mouvements_caisse; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.mouvements_caisse (
    id integer NOT NULL,
    session_caisse_id integer CONSTRAINT mouvements_caisse_session_id_not_null NOT NULL,
    facture_id integer,
    montant numeric(15,2) NOT NULL,
    type_mouvement character varying(50),
    methode_paiement character varying(50) NOT NULL,
    description text,
    date_mouvement timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    cree_par integer,
    type character varying(20) NOT NULL,
    categorie character varying(50) NOT NULL,
    reference_type character varying(50),
    reference_id integer,
    libelle character varying(255),
    solde_apres numeric(15,2),
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    magasin_id integer,
    idempotency_key character varying(80),
    reversed_by_mouvement_id integer,
    reverses_mouvement_id integer,
    reference_externe character varying(100),
    CONSTRAINT chk_mouvement_source CHECK ((((reference_type IS NOT NULL) AND (reference_id IS NOT NULL)) OR ((categorie)::text = ANY (ARRAY[('apport'::character varying)::text, ('retrait_banque'::character varying)::text, ('autre_entree'::character varying)::text, ('autre_sortie'::character varying)::text])))),
    CONSTRAINT chk_mouvements_caisse_montant_pos CHECK ((montant > (0)::numeric)),
    CONSTRAINT mouvements_caisse_categorie_check CHECK (((categorie)::text = ANY (ARRAY[('paiement_client'::character varying)::text, ('acompte_client'::character varying)::text, ('apport'::character varying)::text, ('autre_entree'::character varying)::text, ('depense'::character varying)::text, ('paiement_fournisseur'::character varying)::text, ('retrait_banque'::character varying)::text, ('remboursement_client'::character varying)::text, ('autre_sortie'::character varying)::text, ('correction'::character varying)::text]))),
    CONSTRAINT mouvements_caisse_methode_paiement_check CHECK (((methode_paiement)::text = ANY (ARRAY[('espece'::character varying)::text, ('carte'::character varying)::text, ('cheque'::character varying)::text, ('virement'::character varying)::text, ('mobile_money'::character varying)::text, ('orange_money'::character varying)::text, ('mtn_money'::character varying)::text, ('wave'::character varying)::text, ('moov_money'::character varying)::text]))),
    CONSTRAINT mouvements_caisse_reference_type_check CHECK (((reference_type)::text = ANY (ARRAY[('paiement'::character varying)::text, ('acompte'::character varying)::text, ('acompte_fournisseur'::character varying)::text, ('depense'::character varying)::text, ('paiement_fournisseur'::character varying)::text, ('avoir'::character varying)::text, ('apport'::character varying)::text, ('retrait'::character varying)::text]))),
    CONSTRAINT mouvements_caisse_type_check CHECK (((type)::text = ANY (ARRAY[('encaissement'::character varying)::text, ('decaissement'::character varying)::text]))),
    CONSTRAINT mouvements_caisse_type_mouvement_check CHECK (((type_mouvement)::text = ANY (ARRAY[('vente'::character varying)::text, ('remise'::character varying)::text, ('sortie'::character varying)::text, ('entree_autre'::character varying)::text])))
);


--
-- Name: TABLE mouvements_caisse; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.mouvements_caisse IS 'Cash movements - APPEND ONLY: never UPDATE/DELETE, create reverse movement for cancellation';


--
-- Name: COLUMN mouvements_caisse.type; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.mouvements_caisse.type IS 'encaissement (in) or decaissement (out)';


--
-- Name: COLUMN mouvements_caisse.categorie; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.mouvements_caisse.categorie IS 'Business category of the movement';


--
-- Name: COLUMN mouvements_caisse.reference_type; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.mouvements_caisse.reference_type IS 'Polymorphic type: paiement, acompte, depense, paiement_fournisseur, avoir, apport, retrait';


--
-- Name: COLUMN mouvements_caisse.reference_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.mouvements_caisse.reference_id IS 'ID of the source record';


--
-- Name: COLUMN mouvements_caisse.libelle; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.mouvements_caisse.libelle IS 'Display label for the movement';


--
-- Name: COLUMN mouvements_caisse.solde_apres; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.mouvements_caisse.solde_apres IS 'Running balance after this movement (for real-time display)';


--
-- Name: mouvements_caisse_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.mouvements_caisse_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: mouvements_caisse_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.mouvements_caisse_id_seq OWNED BY public.mouvements_caisse.id;


--
-- Name: mouvements_stock; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.mouvements_stock (
    id integer NOT NULL,
    produit_id integer NOT NULL,
    type_mouvement character varying(20) NOT NULL,
    quantite integer NOT NULL,
    stock_avant integer NOT NULL,
    stock_apres integer NOT NULL,
    raison text,
    reference_liee character varying(50),
    date_mouvement timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    location_id integer,
    transfer_id integer,
    valeur numeric(15,2),
    cout_unitaire numeric(15,2),
    cmp_apres numeric(15,2),
    utilisateur_id integer,
    motif_code text,
    CONSTRAINT mouvements_stock_motif_code_check CHECK (((motif_code IS NULL) OR (motif_code = ANY (ARRAY['casse'::text, 'vol'::text, 'perime'::text, 'erreur'::text, 'consommation'::text, 'don'::text, 'trouve'::text, 'inventaire'::text, 'manquant_transfert'::text])))),
    CONSTRAINT mouvements_stock_type_mouvement_check CHECK (((type_mouvement)::text = ANY (ARRAY['vente'::text, 'ajustement'::text, 'retour'::text, 'commande'::text, 'perte'::text, 'autre'::text, 'transfert'::text, 'reevaluation'::text])))
);


--
-- Name: mouvements_stock_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.mouvements_stock_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: mouvements_stock_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.mouvements_stock_id_seq OWNED BY public.mouvements_stock.id;


--
-- Name: paiements; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.paiements (
    id integer NOT NULL,
    facture_id integer NOT NULL,
    montant numeric(15,2) NOT NULL,
    methode_paiement character varying(50) NOT NULL,
    date_paiement timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    reference character varying(100),
    notes text,
    session_caisse_id integer,
    cree_par integer,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    magasin_id integer,
    idempotency_key character varying(80),
    mouvement_caisse_id integer,
    source character varying(30) DEFAULT 'direct'::character varying NOT NULL,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    deleted_at timestamp without time zone,
    avoir_id integer,
    CONSTRAINT chk_paiement_source CHECK (((source)::text = ANY (ARRAY[('direct'::character varying)::text, ('acompte_application'::character varying)::text, ('reversal'::character varying)::text, ('avoir'::character varying)::text]))),
    CONSTRAINT chk_paiements_montant_pos CHECK ((montant > (0)::numeric)),
    CONSTRAINT paiements_methode_paiement_check CHECK (((methode_paiement)::text = ANY (ARRAY[('espece'::character varying)::text, ('carte'::character varying)::text, ('cheque'::character varying)::text, ('virement'::character varying)::text, ('mobile_money'::character varying)::text, ('orange_money'::character varying)::text, ('mtn_money'::character varying)::text, ('wave'::character varying)::text, ('moov_money'::character varying)::text, ('avoir'::character varying)::text])))
);


--
-- Name: COLUMN paiements.session_caisse_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.paiements.session_caisse_id IS 'Cash register session this payment belongs to';


--
-- Name: COLUMN paiements.magasin_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.paiements.magasin_id IS 'Store where this payment was received - required for cash transactions';


--
-- Name: paiements_fournisseur; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.paiements_fournisseur (
    id integer NOT NULL,
    facture_id integer NOT NULL,
    montant numeric(15,2) NOT NULL,
    methode_paiement character varying(50) NOT NULL,
    date_paiement timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    reference character varying(100),
    notes text,
    effectue_par integer,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    magasin_id integer,
    source character varying(30) DEFAULT 'direct'::character varying NOT NULL,
    mouvement_caisse_id integer,
    session_caisse_id integer,
    idempotency_key character varying(80),
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    deleted_at timestamp without time zone,
    CONSTRAINT chk_paiements_fournisseur_montant_pos CHECK ((montant > (0)::numeric)),
    CONSTRAINT chk_pf_source CHECK (((source)::text = ANY (ARRAY[('direct'::character varying)::text, ('acompte_application'::character varying)::text, ('reversal'::character varying)::text]))),
    CONSTRAINT paiements_fournisseur_methode_paiement_check CHECK (((methode_paiement)::text = ANY (ARRAY[('espece'::character varying)::text, ('carte'::character varying)::text, ('cheque'::character varying)::text, ('virement'::character varying)::text, ('mobile_money'::character varying)::text, ('orange_money'::character varying)::text, ('mtn_money'::character varying)::text, ('wave'::character varying)::text, ('moov_money'::character varying)::text, ('compensation'::character varying)::text])))
);


--
-- Name: COLUMN paiements_fournisseur.magasin_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.paiements_fournisseur.magasin_id IS 'Store from which this supplier payment was made - required for cash transactions';


--
-- Name: paiements_fournisseur_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.paiements_fournisseur_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: paiements_fournisseur_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.paiements_fournisseur_id_seq OWNED BY public.paiements_fournisseur.id;


--
-- Name: paiements_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.paiements_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: paiements_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.paiements_id_seq OWNED BY public.paiements.id;


--
-- Name: payroll_bareme_its; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.payroll_bareme_its (
    id integer NOT NULL,
    ordre integer NOT NULL,
    tranche_min numeric(15,2) DEFAULT 0 NOT NULL,
    tranche_max numeric(15,2),
    taux numeric(6,4) NOT NULL,
    actif boolean DEFAULT true NOT NULL
);


--
-- Name: payroll_bareme_its_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.payroll_bareme_its_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: payroll_bareme_its_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.payroll_bareme_its_id_seq OWNED BY public.payroll_bareme_its.id;


--
-- Name: payroll_cotisations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.payroll_cotisations (
    id integer NOT NULL,
    code character varying(20) NOT NULL,
    libelle character varying(120) NOT NULL,
    taux_salarial numeric(6,4) DEFAULT 0 NOT NULL,
    taux_patronal numeric(6,4) DEFAULT 0 NOT NULL,
    plafond numeric(15,2),
    actif boolean DEFAULT true NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: payroll_cotisations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.payroll_cotisations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: payroll_cotisations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.payroll_cotisations_id_seq OWNED BY public.payroll_cotisations.id;


--
-- Name: payroll_run_numero_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.payroll_run_numero_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: payroll_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.payroll_runs (
    id integer NOT NULL,
    numero character varying(50) NOT NULL,
    periode character varying(7) NOT NULL,
    date_debut date NOT NULL,
    date_fin date NOT NULL,
    statut character varying(20) DEFAULT 'brouillon'::character varying NOT NULL,
    total_brut numeric(15,2) DEFAULT 0 NOT NULL,
    total_commissions numeric(15,2) DEFAULT 0 NOT NULL,
    total_primes numeric(15,2) DEFAULT 0 NOT NULL,
    total_deductions numeric(15,2) DEFAULT 0 NOT NULL,
    total_net numeric(15,2) DEFAULT 0 NOT NULL,
    notes text,
    cree_par integer,
    valide_par integer,
    date_validation timestamp without time zone,
    date_paiement timestamp without time zone,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    total_cnps numeric(15,2) DEFAULT 0 NOT NULL,
    total_its numeric(15,2) DEFAULT 0 NOT NULL,
    total_charges_patronales numeric(15,2) DEFAULT 0 NOT NULL,
    CONSTRAINT payroll_runs_statut_check CHECK (((statut)::text = ANY ((ARRAY['brouillon'::character varying, 'valide'::character varying, 'paye'::character varying, 'annule'::character varying])::text[])))
);


--
-- Name: payroll_runs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.payroll_runs_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: payroll_runs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.payroll_runs_id_seq OWNED BY public.payroll_runs.id;


--
-- Name: payslips; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.payslips (
    id integer NOT NULL,
    payroll_run_id integer NOT NULL,
    employe_id integer NOT NULL,
    salaire_base numeric(15,2) DEFAULT 0 NOT NULL,
    commissions numeric(15,2) DEFAULT 0 NOT NULL,
    primes numeric(15,2) DEFAULT 0 NOT NULL,
    deductions numeric(15,2) DEFAULT 0 NOT NULL,
    salaire_brut numeric(15,2) DEFAULT 0 NOT NULL,
    salaire_net numeric(15,2) DEFAULT 0 NOT NULL,
    statut character varying(20) DEFAULT 'en_attente'::character varying NOT NULL,
    methode_paiement character varying(30),
    date_paiement timestamp without time zone,
    notes text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    retenue_cnps numeric(15,2) DEFAULT 0 NOT NULL,
    retenue_its numeric(15,2) DEFAULT 0 NOT NULL,
    cotisations_patronales numeric(15,2) DEFAULT 0 NOT NULL,
    CONSTRAINT payslips_statut_check CHECK (((statut)::text = ANY ((ARRAY['en_attente'::character varying, 'paye'::character varying])::text[])))
);


--
-- Name: payslips_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.payslips_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: payslips_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.payslips_id_seq OWNED BY public.payslips.id;


--
-- Name: periodes_comptables; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.periodes_comptables (
    id integer NOT NULL,
    exercice integer NOT NULL,
    periode integer NOT NULL,
    date_debut date NOT NULL,
    date_fin date NOT NULL,
    statut character varying(20) DEFAULT 'ouverte'::character varying,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT periodes_comptables_periode_check CHECK (((periode >= 1) AND (periode <= 12))),
    CONSTRAINT periodes_comptables_statut_check CHECK (((statut)::text = ANY (ARRAY[('ouverte'::character varying)::text, ('fermee'::character varying)::text])))
);


--
-- Name: periodes_comptables_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.periodes_comptables_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: periodes_comptables_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.periodes_comptables_id_seq OWNED BY public.periodes_comptables.id;


--
-- Name: piece_comptable_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.piece_comptable_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: plan_comptable; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.plan_comptable (
    id integer NOT NULL,
    numero character varying(20) NOT NULL,
    intitule character varying(255) NOT NULL,
    type_compte character varying(50) NOT NULL,
    categorie character varying(50),
    actif boolean DEFAULT true,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    classe integer DEFAULT 1,
    niveau integer DEFAULT 1,
    compte_parent character varying(8),
    CONSTRAINT plan_comptable_classe_check CHECK (((classe >= 1) AND (classe <= 9)))
);


--
-- Name: plan_comptable_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.plan_comptable_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: plan_comptable_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.plan_comptable_id_seq OWNED BY public.plan_comptable.id;


--
-- Name: produits; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.produits (
    id integer NOT NULL,
    reference character varying(50) NOT NULL,
    nom character varying(255) NOT NULL,
    description text,
    categorie character varying(100),
    prix_achat numeric(15,2) DEFAULT 0.00 NOT NULL,
    prix_vente numeric(15,2) DEFAULT 0.00 NOT NULL,
    stock integer DEFAULT 0 NOT NULL,
    stock_min integer DEFAULT 5 NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    fournisseur_id integer,
    cree_par integer,
    modifie_par integer,
    deleted_at timestamp without time zone,
    code_barre character varying(50),
    image_url character varying(500),
    image_thumbnail character varying(500),
    suivi_lot boolean DEFAULT false,
    suivi_serial boolean DEFAULT false,
    garantie_mois integer DEFAULT 0,
    CONSTRAINT chk_stock_non_negative CHECK ((stock >= 0)),
    CONSTRAINT produits_stock_nonnegative CHECK ((stock >= 0))
);


--
-- Name: COLUMN produits.stock; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.produits.stock IS 'DEPRECATED: Cache column maintained by trigger from stock_par_location. Use stock_par_location for all stock operations.';


--
-- Name: COLUMN produits.image_url; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.produits.image_url IS 'URL to product image (S3 or local storage)';


--
-- Name: COLUMN produits.image_thumbnail; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.produits.image_thumbnail IS 'URL to thumbnail version';


--
-- Name: COLUMN produits.suivi_lot; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.produits.suivi_lot IS 'Enable lot tracking for this product';


--
-- Name: COLUMN produits.suivi_serial; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.produits.suivi_serial IS 'Enable serial number tracking for this product';


--
-- Name: COLUMN produits.garantie_mois; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.produits.garantie_mois IS 'Default warranty period in months';


--
-- Name: produits_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.produits_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: produits_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.produits_id_seq OWNED BY public.produits.id;


--
-- Name: ravitaillement_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.ravitaillement_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: reception_lignes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.reception_lignes (
    id integer NOT NULL,
    reception_id integer NOT NULL,
    produit_id integer NOT NULL,
    quantite_commandee integer NOT NULL,
    quantite_recue integer NOT NULL,
    cout_unitaire numeric(15,2) NOT NULL,
    total_ligne numeric(15,2) NOT NULL,
    ecart integer DEFAULT 0,
    notes text
);


--
-- Name: reception_lignes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.reception_lignes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: reception_lignes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.reception_lignes_id_seq OWNED BY public.reception_lignes.id;


--
-- Name: reception_numero_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.reception_numero_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: receptions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.receptions (
    id integer NOT NULL,
    commande_id integer NOT NULL,
    numero_reception character varying(50) NOT NULL,
    date_reception timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    receptionne_par integer,
    notes text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    location_id integer
);


--
-- Name: COLUMN receptions.location_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.receptions.location_id IS 'Location where goods were physically received';


--
-- Name: receptions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.receptions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: receptions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.receptions_id_seq OWNED BY public.receptions.id;


--
-- Name: retour_lignes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.retour_lignes (
    id integer NOT NULL,
    retour_id integer NOT NULL,
    facture_id integer NOT NULL,
    produit_id integer NOT NULL,
    quantite integer DEFAULT 1 NOT NULL,
    raison character varying(500) NOT NULL,
    prix_unitaire numeric(15,2) NOT NULL,
    total_ligne numeric(15,2) NOT NULL,
    notes text,
    document_ligne_id integer,
    location_id integer,
    CONSTRAINT chk_retour_lignes_qte_pos CHECK ((quantite > 0))
);


--
-- Name: retour_lignes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.retour_lignes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: retour_lignes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.retour_lignes_id_seq OWNED BY public.retour_lignes.id;


--
-- Name: retour_numero_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.retour_numero_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: retours; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.retours (
    id integer NOT NULL,
    numero_retour character varying(50) NOT NULL,
    tiers_id integer NOT NULL,
    date_retour timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    total_remboursement numeric(15,2) DEFAULT 0.00,
    statut character varying(20) DEFAULT 'en_attente'::character varying,
    notes text,
    cree_par integer,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    location_id integer,
    CONSTRAINT retours_statut_check CHECK (((statut)::text = ANY (ARRAY[('en_attente'::character varying)::text, ('traite'::character varying)::text, ('annule'::character varying)::text])))
);


--
-- Name: retours_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.retours_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: retours_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.retours_id_seq OWNED BY public.retours.id;


--
-- Name: roles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.roles (
    id integer NOT NULL,
    nom character varying(100) NOT NULL,
    description text,
    is_system boolean DEFAULT false
);


--
-- Name: roles_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.roles_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: roles_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.roles_id_seq OWNED BY public.roles.id;


--
-- Name: schema_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.schema_migrations (
    filename text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sessions (
    id integer NOT NULL,
    utilisateur_id integer NOT NULL,
    token_hash character varying(255) NOT NULL,
    expires_at timestamp without time zone NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: sessions_caisse; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sessions_caisse (
    id integer NOT NULL,
    utilisateur_id integer,
    date_ouverture timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    date_cloture timestamp without time zone,
    solde_ouverture numeric(15,2) DEFAULT 0.00 NOT NULL,
    solde_fermeture numeric(15,2),
    solde_theorique numeric(15,2),
    ecart numeric(15,2),
    notes_ouverture text,
    notes_fermeture text,
    statut character varying(20) DEFAULT 'ouverte'::character varying,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    magasin_id integer NOT NULL,
    ouverte_par_user_id integer NOT NULL,
    cloturee_par_user_id integer,
    fond_initial numeric(15,2),
    fond_final_compte numeric(15,2),
    solde_theorique_cloture numeric(15,2),
    commentaire_ouverture text,
    commentaire_cloture text,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    totaux_par_methode jsonb,
    expected_cash numeric(15,2),
    session_precedente_id integer,
    fond_laisse numeric(15,2),
    montant_remis numeric(15,2),
    remis_a character varying(150),
    ecart_ouverture numeric(15,2),
    motif_ecart_ouverture text,
    cloture_cle character varying(80),
    ecart_corrige numeric(15,2),
    CONSTRAINT sessions_caisse_fond_laisse_check CHECK (((fond_laisse IS NULL) OR ((fond_laisse >= (0)::numeric) AND (montant_remis IS NOT NULL) AND (montant_remis >= (0)::numeric) AND (fond_final_compte = (fond_laisse + montant_remis))))),
    CONSTRAINT sessions_caisse_statut_check CHECK (((statut)::text = ANY (ARRAY[('ouverte'::character varying)::text, ('cloturee'::character varying)::text])))
);


--
-- Name: TABLE sessions_caisse; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.sessions_caisse IS 'Sessions de caisse quotidiennes';


--
-- Name: COLUMN sessions_caisse.ecart; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions_caisse.ecart IS ' fond_final_compte - solde_theorique_cloture';


--
-- Name: COLUMN sessions_caisse.magasin_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions_caisse.magasin_id IS 'Store this cash session belongs to - each magasin has one open session max';


--
-- Name: COLUMN sessions_caisse.ouverte_par_user_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions_caisse.ouverte_par_user_id IS 'User who opened this session';


--
-- Name: COLUMN sessions_caisse.cloturee_par_user_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions_caisse.cloturee_par_user_id IS 'User who closed this session';


--
-- Name: COLUMN sessions_caisse.fond_initial; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions_caisse.fond_initial IS 'Physical cash count at opening (FCFA)';


--
-- Name: COLUMN sessions_caisse.fond_final_compte; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions_caisse.fond_final_compte IS 'Physical cash count at closing (FCFA)';


--
-- Name: COLUMN sessions_caisse.solde_theorique_cloture; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions_caisse.solde_theorique_cloture IS 'Calculated: fond_initial + encaissements - decaissements';


--
-- Name: COLUMN sessions_caisse.commentaire_cloture; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions_caisse.commentaire_cloture IS 'Required if ecart != 0';


--
-- Name: sessions_caisse_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.sessions_caisse_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: sessions_caisse_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.sessions_caisse_id_seq OWNED BY public.sessions_caisse.id;


--
-- Name: sessions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.sessions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: sessions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.sessions_id_seq OWNED BY public.sessions.id;


--
-- Name: shifts_employes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.shifts_employes (
    id integer NOT NULL,
    employe_id integer NOT NULL,
    date_shift date NOT NULL,
    heure_prevue_debut time without time zone,
    heure_prevue_fin time without time zone,
    heure_debut time without time zone,
    heure_fin time without time zone,
    statut character varying(20) DEFAULT 'prevu'::character varying,
    notes text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT shifts_employes_statut_check CHECK (((statut)::text = ANY (ARRAY[('prevu'::character varying)::text, ('en_cours'::character varying)::text, ('termine'::character varying)::text, ('absent'::character varying)::text])))
);


--
-- Name: shifts_employes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.shifts_employes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: shifts_employes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.shifts_employes_id_seq OWNED BY public.shifts_employes.id;


--
-- Name: stock_locations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.stock_locations (
    id integer NOT NULL,
    code character varying(20) NOT NULL,
    nom character varying(100) NOT NULL,
    adresse text,
    responsable_id integer,
    actif boolean DEFAULT true,
    est_principal boolean DEFAULT false,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    location_type character varying(20) NOT NULL,
    CONSTRAINT stock_locations_location_type_check CHECK (((location_type)::text = ANY (ARRAY[('depot'::character varying)::text, ('magasin'::character varying)::text])))
);


--
-- Name: stock_locations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.stock_locations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: stock_locations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.stock_locations_id_seq OWNED BY public.stock_locations.id;


--
-- Name: stock_par_location; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.stock_par_location (
    id integer NOT NULL,
    produit_id integer NOT NULL,
    location_id integer NOT NULL,
    quantite integer DEFAULT 0 NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    valeur_stock numeric(15,2) DEFAULT 0,
    cmp numeric(15,2) DEFAULT 0,
    CONSTRAINT stock_par_location_quantite_check CHECK ((quantite >= 0))
);


--
-- Name: stock_par_location_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.stock_par_location_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: stock_par_location_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.stock_par_location_id_seq OWNED BY public.stock_par_location.id;


--
-- Name: stock_transfer_lignes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.stock_transfer_lignes (
    id integer NOT NULL,
    transfer_id integer NOT NULL,
    produit_id integer NOT NULL,
    quantite_demandee integer DEFAULT 1 NOT NULL,
    quantite_transferee integer DEFAULT 0 NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    demande_ligne_id integer,
    quantite_recue integer,
    cout_unitaire numeric(15,2),
    CONSTRAINT stock_transfer_lignes_quantite_recue_check CHECK (((quantite_recue IS NULL) OR ((quantite_recue >= 0) AND (quantite_recue <= quantite_transferee))))
);


--
-- Name: COLUMN stock_transfer_lignes.cout_unitaire; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.stock_transfer_lignes.cout_unitaire IS 'Lot 13-E : coût moyen du départ à l''expédition ; la réception et le retour entrent à ce coût.';


--
-- Name: stock_transfer_lignes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.stock_transfer_lignes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: stock_transfer_lignes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.stock_transfer_lignes_id_seq OWNED BY public.stock_transfer_lignes.id;


--
-- Name: stock_transfers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.stock_transfers (
    id integer NOT NULL,
    numero_transfer character varying(50) NOT NULL,
    location_source_id integer NOT NULL,
    location_destination_id integer NOT NULL,
    date_transfer timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    statut public.transfer_statut_new DEFAULT 'en_preparation'::public.transfer_statut_new,
    notes text,
    cree_par integer,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    demande_id integer,
    expedie_par integer,
    expedie_le timestamp without time zone,
    recu_par integer,
    recu_le timestamp without time zone
);


--
-- Name: COLUMN stock_transfers.expedie_le; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.stock_transfers.expedie_le IS 'Lot 13-E : date d''expédition. Un transfert en route sans cette date (antérieur à la 129) ne se réceptionne pas.';


--
-- Name: stock_transfers_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.stock_transfers_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: stock_transfers_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.stock_transfers_id_seq OWNED BY public.stock_transfers.id;


--
-- Name: three_way_match_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.three_way_match_config (
    id integer DEFAULT 1 NOT NULL,
    qte_tolerance_pct numeric(6,4) DEFAULT 0.0000 NOT NULL,
    prix_tolerance_pct numeric(6,4) DEFAULT 0.0500 NOT NULL,
    bloquer boolean DEFAULT false NOT NULL,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT three_way_match_config_id_check CHECK ((id = 1))
);


--
-- Name: tiers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tiers (
    id integer NOT NULL,
    code character varying(20) NOT NULL,
    raison_sociale character varying(255) NOT NULL,
    prenom character varying(100),
    telephone character varying(20),
    email character varying(255),
    adresse text,
    nif character varying(50),
    rccm character varying(50),
    est_client boolean DEFAULT false NOT NULL,
    est_fournisseur boolean DEFAULT false NOT NULL,
    credit_max numeric(15,2) DEFAULT 0.00,
    credit_encours numeric(15,2) DEFAULT 0.00,
    delai_paiement character varying(50),
    solde_client_actuel numeric(15,2) DEFAULT 0.00,
    acompte_client_disponible numeric(15,2) DEFAULT 0.00,
    solde_fournisseur_actuel numeric(15,2) DEFAULT 0.00,
    delai_livraison integer DEFAULT 7,
    notes text,
    deleted_at timestamp without time zone,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    credit_bloque boolean DEFAULT false NOT NULL,
    credit_bloque_motif text,
    credit_bloque_le timestamp without time zone,
    archive_le timestamp without time zone,
    CONSTRAINT tiers_at_least_one_role CHECK ((est_client OR est_fournisseur)),
    CONSTRAINT tiers_credit_bloque_motif CHECK (
CASE
    WHEN credit_bloque THEN ((credit_bloque_motif IS NOT NULL) AND (btrim(credit_bloque_motif) <> ''::text) AND (credit_bloque_le IS NOT NULL))
    ELSE ((credit_bloque_motif IS NULL) AND (credit_bloque_le IS NULL))
END),
    CONSTRAINT tiers_credit_max_positif CHECK (((credit_max IS NULL) OR (credit_max >= (0)::numeric)))
);


--
-- Name: TABLE tiers; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.tiers IS 'Unified third-party table: a tiers can be client, fournisseur, or both simultaneously';


--
-- Name: COLUMN tiers.est_client; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tiers.est_client IS 'True if this tiers buys from us (client role)';


--
-- Name: COLUMN tiers.credit_max; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tiers.credit_max IS 'Crédit accordé (lot 06-A) : NULL = sans limite (choix du gérant), 0 = pas de crédit (défaut), > 0 = plafond en FCFA. Le client comptoir (code PASS) n''achète jamais à crédit.';


--
-- Name: COLUMN tiers.credit_bloque; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tiers.credit_bloque IS 'Crédit coupé par le gérant (lot 06-A) : toute vente à crédit est refusée, plafond libre ou non.';


--
-- Name: COLUMN tiers.est_fournisseur; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tiers.est_fournisseur IS 'True if this tiers sells to us (fournisseur role)';


--
-- Name: COLUMN tiers.solde_client_actuel; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tiers.solde_client_actuel IS 'Cached: sum of outstanding client invoices (positive = tiers owes us)';


--
-- Name: COLUMN tiers.solde_fournisseur_actuel; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tiers.solde_fournisseur_actuel IS 'Cached: sum of outstanding supplier invoices (positive = we owe tiers)';


--
-- Name: tiers_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.tiers_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: tiers_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.tiers_id_seq OWNED BY public.tiers.id;


--
-- Name: transfer_numero_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.transfer_numero_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: transfert_caisse_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.transfert_caisse_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: user_location_roles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_location_roles (
    id integer NOT NULL,
    utilisateur_id integer NOT NULL,
    location_id integer NOT NULL,
    est_defaut boolean DEFAULT false NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: TABLE user_location_roles; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.user_location_roles IS 'Affectations utilisateur ↔ emplacement (lot 13-C : seule table). est_defaut = emplacement par défaut, un au plus par utilisateur.';


--
-- Name: user_location_roles_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.user_location_roles_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: user_location_roles_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.user_location_roles_id_seq OWNED BY public.user_location_roles.id;


--
-- Name: user_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_sessions (
    id integer NOT NULL,
    utilisateur_id integer NOT NULL,
    token_hash character varying(255) NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    expires_at timestamp without time zone NOT NULL,
    revoked_at timestamp without time zone,
    ip_address character varying(45),
    user_agent text,
    is_active boolean DEFAULT true
);


--
-- Name: TABLE user_sessions; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.user_sessions IS 'Session tracking for token revocation';


--
-- Name: user_sessions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.user_sessions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: user_sessions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.user_sessions_id_seq OWNED BY public.user_sessions.id;


--
-- Name: utilisateurs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.utilisateurs (
    id integer NOT NULL,
    username character varying(100) NOT NULL,
    email character varying(255),
    password_hash character varying(255) NOT NULL,
    nom_complet character varying(255),
    actif boolean DEFAULT true NOT NULL,
    dernier_login timestamp without time zone,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    must_change_password boolean DEFAULT false NOT NULL,
    role_id integer NOT NULL
);


--
-- Name: utilisateurs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.utilisateurs_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: utilisateurs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.utilisateurs_id_seq OWNED BY public.utilisateurs.id;


--
-- Name: v_caisse_audit; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.v_caisse_audit AS
 SELECT 'acompte_client'::text AS source_kind,
    a.id AS source_id,
    a.tiers_id,
    a.montant,
    a.methode_paiement,
    a.date_acompte AS source_date,
    a.session_caisse_id,
    a.mouvement_caisse_id,
    a.magasin_id,
        CASE
            WHEN (((a.methode_paiement)::text = 'espece'::text) AND (a.mouvement_caisse_id IS NULL)) THEN true
            ELSE false
        END AS is_orphan
   FROM public.acomptes_clients a
  WHERE (a.deleted_at IS NULL)
UNION ALL
 SELECT 'acompte_fournisseur'::text AS source_kind,
    af.id AS source_id,
    af.tiers_id,
    af.montant,
    af.methode_paiement,
    af.date_acompte AS source_date,
    af.session_caisse_id,
    af.mouvement_caisse_id,
    af.magasin_id,
        CASE
            WHEN (((af.methode_paiement)::text = 'espece'::text) AND (af.mouvement_caisse_id IS NULL)) THEN true
            ELSE false
        END AS is_orphan
   FROM public.acomptes_fournisseur af
  WHERE (af.deleted_at IS NULL)
UNION ALL
 SELECT 'paiement'::text AS source_kind,
    p.id AS source_id,
    f.tiers_id,
    p.montant,
    p.methode_paiement,
    p.date_paiement AS source_date,
    p.session_caisse_id,
    p.mouvement_caisse_id,
    NULL::integer AS magasin_id,
        CASE
            WHEN (((p.methode_paiement)::text = 'espece'::text) AND ((p.source)::text = 'direct'::text) AND (p.mouvement_caisse_id IS NULL)) THEN true
            ELSE false
        END AS is_orphan
   FROM (public.paiements p
     JOIN public.factures f ON ((p.facture_id = f.id)))
  WHERE (p.deleted_at IS NULL);


--
-- Name: VIEW v_caisse_audit; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON VIEW public.v_caisse_audit IS 'Unified ledger: every money-in/out source. is_orphan=true → cash event missing mouvements_caisse link.';


--
-- Name: v_demandes_reapprovisionnement; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.v_demandes_reapprovisionnement AS
 SELECT d.id,
    d.numero,
    d.magasin_id,
    d.depot_id,
    d.statut,
    d.created_by_user_id,
    d.decided_by_user_id,
    d.executed_by_user_id,
    d.closed_by_user_id,
    d.date_creation,
    d.date_envoi,
    d.date_decision,
    d.date_execution,
    d.date_livraison,
    d.date_cloture,
    d.motif,
    d.raison_refus,
    d.transfert_id,
    d.updated_at,
    m.code AS magasin_code,
    m.nom AS magasin_nom,
    dp.code AS depot_code,
    dp.nom AS depot_nom,
    u1.username AS created_by_username,
    u1.nom_complet AS created_by_nom,
    u2.username AS decided_by_username,
    u2.nom_complet AS decided_by_nom,
    u3.username AS executed_by_username,
    u3.nom_complet AS executed_by_nom,
    u4.username AS closed_by_username,
    u4.nom_complet AS closed_by_nom,
    st.numero_transfer
   FROM (((((((public.demandes_reapprovisionnement d
     JOIN public.stock_locations m ON ((d.magasin_id = m.id)))
     JOIN public.stock_locations dp ON ((d.depot_id = dp.id)))
     LEFT JOIN public.utilisateurs u1 ON ((d.created_by_user_id = u1.id)))
     LEFT JOIN public.utilisateurs u2 ON ((d.decided_by_user_id = u2.id)))
     LEFT JOIN public.utilisateurs u3 ON ((d.executed_by_user_id = u3.id)))
     LEFT JOIN public.utilisateurs u4 ON ((d.closed_by_user_id = u4.id)))
     LEFT JOIN public.stock_transfers st ON ((d.transfert_id = st.id)));


--
-- Name: VIEW v_demandes_reapprovisionnement; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON VIEW public.v_demandes_reapprovisionnement IS 'Convenience view for demande details with related data';


--
-- Name: vue_session_methode_totaux; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vue_session_methode_totaux AS
 SELECT session_caisse_id,
    methode_paiement,
    COALESCE(sum(
        CASE
            WHEN ((type)::text = 'encaissement'::text) THEN montant
            ELSE (0)::numeric
        END), (0)::numeric) AS total_encaissements,
    COALESCE(sum(
        CASE
            WHEN ((type)::text = 'decaissement'::text) THEN montant
            ELSE (0)::numeric
        END), (0)::numeric) AS total_decaissements,
    count(*) AS nb_mouvements
   FROM public.mouvements_caisse mc
  GROUP BY session_caisse_id, methode_paiement;


--
-- Name: VIEW vue_session_methode_totaux; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON VIEW public.vue_session_methode_totaux IS 'Totaux par session et par mode de paiement — utilisés par la clôture de caisse.';


--
-- Name: acompte_applications id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acompte_applications ALTER COLUMN id SET DEFAULT nextval('public.acompte_applications_id_seq'::regclass);


--
-- Name: acompte_applications_fournisseur id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acompte_applications_fournisseur ALTER COLUMN id SET DEFAULT nextval('public.acompte_applications_fournisseur_id_seq'::regclass);


--
-- Name: acomptes_clients id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_clients ALTER COLUMN id SET DEFAULT nextval('public.acomptes_clients_id_seq'::regclass);


--
-- Name: acomptes_fournisseur id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_fournisseur ALTER COLUMN id SET DEFAULT nextval('public.acomptes_fournisseur_id_seq'::regclass);


--
-- Name: attachments id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attachments ALTER COLUMN id SET DEFAULT nextval('public.attachments_id_seq'::regclass);


--
-- Name: audit_log id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_log ALTER COLUMN id SET DEFAULT nextval('public.audit_log_id_seq'::regclass);


--
-- Name: bon_livraison_lignes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bon_livraison_lignes ALTER COLUMN id SET DEFAULT nextval('public.bon_livraison_lignes_id_seq'::regclass);


--
-- Name: bons_livraison id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bons_livraison ALTER COLUMN id SET DEFAULT nextval('public.bons_livraison_id_seq'::regclass);


--
-- Name: categories_depenses id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.categories_depenses ALTER COLUMN id SET DEFAULT nextval('public.categories_depenses_id_seq'::regclass);


--
-- Name: commande_lignes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commande_lignes ALTER COLUMN id SET DEFAULT nextval('public.commande_lignes_id_seq'::regclass);


--
-- Name: commandes_fournisseur id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commandes_fournisseur ALTER COLUMN id SET DEFAULT nextval('public.commandes_fournisseur_id_seq'::regclass);


--
-- Name: commissions_ventes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commissions_ventes ALTER COLUMN id SET DEFAULT nextval('public.commissions_ventes_id_seq'::regclass);


--
-- Name: compensations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.compensations ALTER COLUMN id SET DEFAULT nextval('public.compensations_id_seq'::regclass);


--
-- Name: compte_client_lignes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.compte_client_lignes ALTER COLUMN id SET DEFAULT nextval('public.compte_client_lignes_id_seq'::regclass);


--
-- Name: compte_fournisseur_lignes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.compte_fournisseur_lignes ALTER COLUMN id SET DEFAULT nextval('public.compte_fournisseur_lignes_id_seq'::regclass);


--
-- Name: crm_interactions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_interactions ALTER COLUMN id SET DEFAULT nextval('public.crm_interactions_id_seq'::regclass);


--
-- Name: crm_taches id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_taches ALTER COLUMN id SET DEFAULT nextval('public.crm_taches_id_seq'::regclass);


--
-- Name: demandes_reapprovisionnement id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement ALTER COLUMN id SET DEFAULT nextval('public.demandes_reapprovisionnement_id_seq'::regclass);


--
-- Name: demandes_reapprovisionnement_history id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement_history ALTER COLUMN id SET DEFAULT nextval('public.demandes_reapprovisionnement_history_id_seq'::regclass);


--
-- Name: demandes_reapprovisionnement_lignes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement_lignes ALTER COLUMN id SET DEFAULT nextval('public.demandes_reapprovisionnement_lignes_id_seq'::regclass);


--
-- Name: depenses id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.depenses ALTER COLUMN id SET DEFAULT nextval('public.depenses_id_seq'::regclass);


--
-- Name: devis id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.devis ALTER COLUMN id SET DEFAULT nextval('public.devis_id_seq'::regclass);


--
-- Name: devis_lignes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.devis_lignes ALTER COLUMN id SET DEFAULT nextval('public.devis_lignes_id_seq'::regclass);


--
-- Name: document_lignes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.document_lignes ALTER COLUMN id SET DEFAULT nextval('public.document_lignes_id_seq'::regclass);


--
-- Name: ecritures_comptables id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ecritures_comptables ALTER COLUMN id SET DEFAULT nextval('public.ecritures_comptables_id_seq'::regclass);


--
-- Name: employes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.employes ALTER COLUMN id SET DEFAULT nextval('public.employes_id_seq'::regclass);


--
-- Name: facture_avoir_lignes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facture_avoir_lignes ALTER COLUMN id SET DEFAULT nextval('public.facture_avoir_lignes_id_seq'::regclass);


--
-- Name: facture_fournisseur_lignes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facture_fournisseur_lignes ALTER COLUMN id SET DEFAULT nextval('public.facture_fournisseur_lignes_id_seq'::regclass);


--
-- Name: factures id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures ALTER COLUMN id SET DEFAULT nextval('public.factures_id_seq'::regclass);


--
-- Name: factures_avoir id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_avoir ALTER COLUMN id SET DEFAULT nextval('public.factures_avoir_id_seq'::regclass);


--
-- Name: factures_fournisseur id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_fournisseur ALTER COLUMN id SET DEFAULT nextval('public.factures_fournisseur_id_seq'::regclass);


--
-- Name: inventaire_lignes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventaire_lignes ALTER COLUMN id SET DEFAULT nextval('public.inventaire_lignes_id_seq'::regclass);


--
-- Name: inventaires id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventaires ALTER COLUMN id SET DEFAULT nextval('public.inventaires_id_seq'::regclass);


--
-- Name: magasins id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.magasins ALTER COLUMN id SET DEFAULT nextval('public.magasins_id_seq'::regclass);


--
-- Name: mouvements_caisse id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mouvements_caisse ALTER COLUMN id SET DEFAULT nextval('public.mouvements_caisse_id_seq'::regclass);


--
-- Name: mouvements_stock id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mouvements_stock ALTER COLUMN id SET DEFAULT nextval('public.mouvements_stock_id_seq'::regclass);


--
-- Name: paiements id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.paiements ALTER COLUMN id SET DEFAULT nextval('public.paiements_id_seq'::regclass);


--
-- Name: paiements_fournisseur id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.paiements_fournisseur ALTER COLUMN id SET DEFAULT nextval('public.paiements_fournisseur_id_seq'::regclass);


--
-- Name: payroll_bareme_its id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payroll_bareme_its ALTER COLUMN id SET DEFAULT nextval('public.payroll_bareme_its_id_seq'::regclass);


--
-- Name: payroll_cotisations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payroll_cotisations ALTER COLUMN id SET DEFAULT nextval('public.payroll_cotisations_id_seq'::regclass);


--
-- Name: payroll_runs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payroll_runs ALTER COLUMN id SET DEFAULT nextval('public.payroll_runs_id_seq'::regclass);


--
-- Name: payslips id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payslips ALTER COLUMN id SET DEFAULT nextval('public.payslips_id_seq'::regclass);


--
-- Name: periodes_comptables id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.periodes_comptables ALTER COLUMN id SET DEFAULT nextval('public.periodes_comptables_id_seq'::regclass);


--
-- Name: plan_comptable id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plan_comptable ALTER COLUMN id SET DEFAULT nextval('public.plan_comptable_id_seq'::regclass);


--
-- Name: produits id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.produits ALTER COLUMN id SET DEFAULT nextval('public.produits_id_seq'::regclass);


--
-- Name: reception_lignes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reception_lignes ALTER COLUMN id SET DEFAULT nextval('public.reception_lignes_id_seq'::regclass);


--
-- Name: receptions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.receptions ALTER COLUMN id SET DEFAULT nextval('public.receptions_id_seq'::regclass);


--
-- Name: retour_lignes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.retour_lignes ALTER COLUMN id SET DEFAULT nextval('public.retour_lignes_id_seq'::regclass);


--
-- Name: retours id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.retours ALTER COLUMN id SET DEFAULT nextval('public.retours_id_seq'::regclass);


--
-- Name: roles id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.roles ALTER COLUMN id SET DEFAULT nextval('public.roles_id_seq'::regclass);


--
-- Name: sessions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions ALTER COLUMN id SET DEFAULT nextval('public.sessions_id_seq'::regclass);


--
-- Name: sessions_caisse id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions_caisse ALTER COLUMN id SET DEFAULT nextval('public.sessions_caisse_id_seq'::regclass);


--
-- Name: shifts_employes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.shifts_employes ALTER COLUMN id SET DEFAULT nextval('public.shifts_employes_id_seq'::regclass);


--
-- Name: stock_locations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_locations ALTER COLUMN id SET DEFAULT nextval('public.stock_locations_id_seq'::regclass);


--
-- Name: stock_par_location id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_par_location ALTER COLUMN id SET DEFAULT nextval('public.stock_par_location_id_seq'::regclass);


--
-- Name: stock_transfer_lignes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_transfer_lignes ALTER COLUMN id SET DEFAULT nextval('public.stock_transfer_lignes_id_seq'::regclass);


--
-- Name: stock_transfers id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_transfers ALTER COLUMN id SET DEFAULT nextval('public.stock_transfers_id_seq'::regclass);


--
-- Name: tiers id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tiers ALTER COLUMN id SET DEFAULT nextval('public.tiers_id_seq'::regclass);


--
-- Name: user_location_roles id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_location_roles ALTER COLUMN id SET DEFAULT nextval('public.user_location_roles_id_seq'::regclass);


--
-- Name: user_sessions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_sessions ALTER COLUMN id SET DEFAULT nextval('public.user_sessions_id_seq'::regclass);


--
-- Name: utilisateurs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.utilisateurs ALTER COLUMN id SET DEFAULT nextval('public.utilisateurs_id_seq'::regclass);


--
-- Name: acompte_applications_fournisseur acompte_applications_fournisseur_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acompte_applications_fournisseur
    ADD CONSTRAINT acompte_applications_fournisseur_pkey PRIMARY KEY (id);


--
-- Name: acompte_applications acompte_applications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acompte_applications
    ADD CONSTRAINT acompte_applications_pkey PRIMARY KEY (id);


--
-- Name: acomptes_clients acomptes_clients_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_clients
    ADD CONSTRAINT acomptes_clients_pkey PRIMARY KEY (id);


--
-- Name: acomptes_fournisseur acomptes_fournisseur_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_fournisseur
    ADD CONSTRAINT acomptes_fournisseur_pkey PRIMARY KEY (id);


--
-- Name: attachments attachments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attachments
    ADD CONSTRAINT attachments_pkey PRIMARY KEY (id);


--
-- Name: audit_log audit_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_pkey PRIMARY KEY (id);


--
-- Name: bon_livraison_lignes bon_livraison_lignes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bon_livraison_lignes
    ADD CONSTRAINT bon_livraison_lignes_pkey PRIMARY KEY (id);


--
-- Name: bons_livraison bons_livraison_numero_bl_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bons_livraison
    ADD CONSTRAINT bons_livraison_numero_bl_key UNIQUE (numero_bl);


--
-- Name: bons_livraison bons_livraison_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bons_livraison
    ADD CONSTRAINT bons_livraison_pkey PRIMARY KEY (id);


--
-- Name: categories_depenses categories_depenses_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.categories_depenses
    ADD CONSTRAINT categories_depenses_code_key UNIQUE (code);


--
-- Name: categories_depenses categories_depenses_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.categories_depenses
    ADD CONSTRAINT categories_depenses_pkey PRIMARY KEY (id);


--
-- Name: paiements chk_paiement_acompte_no_session; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.paiements
    ADD CONSTRAINT chk_paiement_acompte_no_session CHECK ((((source)::text <> 'acompte_application'::text) OR (session_caisse_id IS NULL))) NOT VALID;


--
-- Name: paiements chk_paiement_espece_session; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.paiements
    ADD CONSTRAINT chk_paiement_espece_session CHECK ((((methode_paiement)::text <> 'espece'::text) OR ((source)::text = 'acompte_application'::text) OR (session_caisse_id IS NOT NULL))) NOT VALID;


--
-- Name: commande_lignes commande_lignes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commande_lignes
    ADD CONSTRAINT commande_lignes_pkey PRIMARY KEY (id);


--
-- Name: commandes_fournisseur commandes_fournisseur_numero_commande_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commandes_fournisseur
    ADD CONSTRAINT commandes_fournisseur_numero_commande_key UNIQUE (numero_commande);


--
-- Name: commandes_fournisseur commandes_fournisseur_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commandes_fournisseur
    ADD CONSTRAINT commandes_fournisseur_pkey PRIMARY KEY (id);


--
-- Name: commissions_ventes commissions_ventes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commissions_ventes
    ADD CONSTRAINT commissions_ventes_pkey PRIMARY KEY (id);


--
-- Name: company_settings company_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.company_settings
    ADD CONSTRAINT company_settings_pkey PRIMARY KEY (id);


--
-- Name: compensations compensations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.compensations
    ADD CONSTRAINT compensations_pkey PRIMARY KEY (id);


--
-- Name: compte_client_lignes compte_client_lignes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.compte_client_lignes
    ADD CONSTRAINT compte_client_lignes_pkey PRIMARY KEY (id);


--
-- Name: compte_fournisseur_lignes compte_fournisseur_lignes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.compte_fournisseur_lignes
    ADD CONSTRAINT compte_fournisseur_lignes_pkey PRIMARY KEY (id);


--
-- Name: crm_interactions crm_interactions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_interactions
    ADD CONSTRAINT crm_interactions_pkey PRIMARY KEY (id);


--
-- Name: crm_taches crm_taches_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_taches
    ADD CONSTRAINT crm_taches_pkey PRIMARY KEY (id);


--
-- Name: demandes_reapprovisionnement_history demandes_reapprovisionnement_history_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement_history
    ADD CONSTRAINT demandes_reapprovisionnement_history_pkey PRIMARY KEY (id);


--
-- Name: demandes_reapprovisionnement_lignes demandes_reapprovisionnement_lignes_demande_id_produit_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement_lignes
    ADD CONSTRAINT demandes_reapprovisionnement_lignes_demande_id_produit_id_key UNIQUE (demande_id, produit_id);


--
-- Name: demandes_reapprovisionnement_lignes demandes_reapprovisionnement_lignes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement_lignes
    ADD CONSTRAINT demandes_reapprovisionnement_lignes_pkey PRIMARY KEY (id);


--
-- Name: demandes_reapprovisionnement demandes_reapprovisionnement_numero_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement
    ADD CONSTRAINT demandes_reapprovisionnement_numero_key UNIQUE (numero);


--
-- Name: demandes_reapprovisionnement demandes_reapprovisionnement_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement
    ADD CONSTRAINT demandes_reapprovisionnement_pkey PRIMARY KEY (id);


--
-- Name: depenses depenses_numero_depense_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.depenses
    ADD CONSTRAINT depenses_numero_depense_key UNIQUE (numero_depense);


--
-- Name: depenses depenses_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.depenses
    ADD CONSTRAINT depenses_pkey PRIMARY KEY (id);


--
-- Name: devis_lignes devis_lignes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.devis_lignes
    ADD CONSTRAINT devis_lignes_pkey PRIMARY KEY (id);


--
-- Name: devis devis_numero_devis_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.devis
    ADD CONSTRAINT devis_numero_devis_key UNIQUE (numero_devis);


--
-- Name: devis devis_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.devis
    ADD CONSTRAINT devis_pkey PRIMARY KEY (id);


--
-- Name: document_lignes document_lignes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.document_lignes
    ADD CONSTRAINT document_lignes_pkey PRIMARY KEY (id);


--
-- Name: ecritures_comptables ecritures_comptables_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ecritures_comptables
    ADD CONSTRAINT ecritures_comptables_pkey PRIMARY KEY (id);


--
-- Name: employes employes_matricule_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.employes
    ADD CONSTRAINT employes_matricule_key UNIQUE (matricule);


--
-- Name: employes employes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.employes
    ADD CONSTRAINT employes_pkey PRIMARY KEY (id);


--
-- Name: employes employes_utilisateur_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.employes
    ADD CONSTRAINT employes_utilisateur_id_key UNIQUE (utilisateur_id);


--
-- Name: facture_avoir_lignes facture_avoir_lignes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facture_avoir_lignes
    ADD CONSTRAINT facture_avoir_lignes_pkey PRIMARY KEY (id);


--
-- Name: facture_fournisseur_lignes facture_fournisseur_lignes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facture_fournisseur_lignes
    ADD CONSTRAINT facture_fournisseur_lignes_pkey PRIMARY KEY (id);


--
-- Name: factures_avoir factures_avoir_numero_avoir_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_avoir
    ADD CONSTRAINT factures_avoir_numero_avoir_key UNIQUE (numero_avoir);


--
-- Name: factures_avoir factures_avoir_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_avoir
    ADD CONSTRAINT factures_avoir_pkey PRIMARY KEY (id);


--
-- Name: factures_fournisseur factures_fournisseur_numero_facture_interne_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_fournisseur
    ADD CONSTRAINT factures_fournisseur_numero_facture_interne_key UNIQUE (numero_facture_interne);


--
-- Name: factures_fournisseur factures_fournisseur_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_fournisseur
    ADD CONSTRAINT factures_fournisseur_pkey PRIMARY KEY (id);


--
-- Name: factures_fournisseur factures_fournisseur_tiers_id_numero_facture_fournisseur_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_fournisseur
    ADD CONSTRAINT factures_fournisseur_tiers_id_numero_facture_fournisseur_key UNIQUE (tiers_id, numero_facture_fournisseur);


--
-- Name: factures factures_numero_facture_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures
    ADD CONSTRAINT factures_numero_facture_key UNIQUE (numero_facture);


--
-- Name: factures factures_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures
    ADD CONSTRAINT factures_pkey PRIMARY KEY (id);


--
-- Name: inventaire_lignes inventaire_lignes_inventaire_produit_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventaire_lignes
    ADD CONSTRAINT inventaire_lignes_inventaire_produit_key UNIQUE (inventaire_id, produit_id);


--
-- Name: inventaire_lignes inventaire_lignes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventaire_lignes
    ADD CONSTRAINT inventaire_lignes_pkey PRIMARY KEY (id);


--
-- Name: inventaires inventaires_numero_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventaires
    ADD CONSTRAINT inventaires_numero_key UNIQUE (numero);


--
-- Name: inventaires inventaires_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventaires
    ADD CONSTRAINT inventaires_pkey PRIMARY KEY (id);


--
-- Name: magasins magasins_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.magasins
    ADD CONSTRAINT magasins_code_key UNIQUE (code);


--
-- Name: magasins magasins_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.magasins
    ADD CONSTRAINT magasins_pkey PRIMARY KEY (id);


--
-- Name: mouvements_caisse mouvements_caisse_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mouvements_caisse
    ADD CONSTRAINT mouvements_caisse_pkey PRIMARY KEY (id);


--
-- Name: mouvements_stock mouvements_stock_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mouvements_stock
    ADD CONSTRAINT mouvements_stock_pkey PRIMARY KEY (id);


--
-- Name: paiements_fournisseur paiements_fournisseur_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.paiements_fournisseur
    ADD CONSTRAINT paiements_fournisseur_pkey PRIMARY KEY (id);


--
-- Name: paiements paiements_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.paiements
    ADD CONSTRAINT paiements_pkey PRIMARY KEY (id);


--
-- Name: payroll_bareme_its payroll_bareme_its_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payroll_bareme_its
    ADD CONSTRAINT payroll_bareme_its_pkey PRIMARY KEY (id);


--
-- Name: payroll_cotisations payroll_cotisations_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payroll_cotisations
    ADD CONSTRAINT payroll_cotisations_code_key UNIQUE (code);


--
-- Name: payroll_cotisations payroll_cotisations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payroll_cotisations
    ADD CONSTRAINT payroll_cotisations_pkey PRIMARY KEY (id);


--
-- Name: payroll_runs payroll_runs_numero_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payroll_runs
    ADD CONSTRAINT payroll_runs_numero_key UNIQUE (numero);


--
-- Name: payroll_runs payroll_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payroll_runs
    ADD CONSTRAINT payroll_runs_pkey PRIMARY KEY (id);


--
-- Name: payslips payslips_payroll_run_id_employe_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payslips
    ADD CONSTRAINT payslips_payroll_run_id_employe_id_key UNIQUE (payroll_run_id, employe_id);


--
-- Name: payslips payslips_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payslips
    ADD CONSTRAINT payslips_pkey PRIMARY KEY (id);


--
-- Name: periodes_comptables periodes_comptables_exercice_periode_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.periodes_comptables
    ADD CONSTRAINT periodes_comptables_exercice_periode_key UNIQUE (exercice, periode);


--
-- Name: periodes_comptables periodes_comptables_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.periodes_comptables
    ADD CONSTRAINT periodes_comptables_pkey PRIMARY KEY (id);


--
-- Name: plan_comptable plan_comptable_numero_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plan_comptable
    ADD CONSTRAINT plan_comptable_numero_key UNIQUE (numero);


--
-- Name: plan_comptable plan_comptable_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plan_comptable
    ADD CONSTRAINT plan_comptable_pkey PRIMARY KEY (id);


--
-- Name: produits produits_code_barre_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.produits
    ADD CONSTRAINT produits_code_barre_key UNIQUE (code_barre);


--
-- Name: produits produits_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.produits
    ADD CONSTRAINT produits_pkey PRIMARY KEY (id);


--
-- Name: produits produits_reference_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.produits
    ADD CONSTRAINT produits_reference_key UNIQUE (reference);


--
-- Name: reception_lignes reception_lignes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reception_lignes
    ADD CONSTRAINT reception_lignes_pkey PRIMARY KEY (id);


--
-- Name: receptions receptions_numero_reception_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.receptions
    ADD CONSTRAINT receptions_numero_reception_key UNIQUE (numero_reception);


--
-- Name: receptions receptions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.receptions
    ADD CONSTRAINT receptions_pkey PRIMARY KEY (id);


--
-- Name: retour_lignes retour_lignes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.retour_lignes
    ADD CONSTRAINT retour_lignes_pkey PRIMARY KEY (id);


--
-- Name: retours retours_numero_retour_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.retours
    ADD CONSTRAINT retours_numero_retour_key UNIQUE (numero_retour);


--
-- Name: retours retours_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.retours
    ADD CONSTRAINT retours_pkey PRIMARY KEY (id);


--
-- Name: roles roles_nom_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.roles
    ADD CONSTRAINT roles_nom_key UNIQUE (nom);


--
-- Name: roles roles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.roles
    ADD CONSTRAINT roles_pkey PRIMARY KEY (id);


--
-- Name: schema_migrations schema_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schema_migrations
    ADD CONSTRAINT schema_migrations_pkey PRIMARY KEY (filename);


--
-- Name: sessions_caisse sessions_caisse_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions_caisse
    ADD CONSTRAINT sessions_caisse_pkey PRIMARY KEY (id);


--
-- Name: sessions sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (id);


--
-- Name: shifts_employes shifts_employes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.shifts_employes
    ADD CONSTRAINT shifts_employes_pkey PRIMARY KEY (id);


--
-- Name: stock_locations stock_locations_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_locations
    ADD CONSTRAINT stock_locations_code_key UNIQUE (code);


--
-- Name: stock_locations stock_locations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_locations
    ADD CONSTRAINT stock_locations_pkey PRIMARY KEY (id);


--
-- Name: stock_par_location stock_par_location_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_par_location
    ADD CONSTRAINT stock_par_location_pkey PRIMARY KEY (id);


--
-- Name: stock_par_location stock_par_location_produit_id_location_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_par_location
    ADD CONSTRAINT stock_par_location_produit_id_location_id_key UNIQUE (produit_id, location_id);


--
-- Name: stock_transfer_lignes stock_transfer_lignes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_transfer_lignes
    ADD CONSTRAINT stock_transfer_lignes_pkey PRIMARY KEY (id);


--
-- Name: stock_transfer_lignes stock_transfer_lignes_transfer_id_produit_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_transfer_lignes
    ADD CONSTRAINT stock_transfer_lignes_transfer_id_produit_id_key UNIQUE (transfer_id, produit_id);


--
-- Name: stock_transfers stock_transfers_numero_transfer_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_transfers
    ADD CONSTRAINT stock_transfers_numero_transfer_key UNIQUE (numero_transfer);


--
-- Name: stock_transfers stock_transfers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_transfers
    ADD CONSTRAINT stock_transfers_pkey PRIMARY KEY (id);


--
-- Name: three_way_match_config three_way_match_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.three_way_match_config
    ADD CONSTRAINT three_way_match_config_pkey PRIMARY KEY (id);


--
-- Name: tiers tiers_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tiers
    ADD CONSTRAINT tiers_code_key UNIQUE (code);


--
-- Name: tiers tiers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tiers
    ADD CONSTRAINT tiers_pkey PRIMARY KEY (id);


--
-- Name: user_location_roles user_location_roles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_location_roles
    ADD CONSTRAINT user_location_roles_pkey PRIMARY KEY (id);


--
-- Name: user_location_roles user_location_roles_utilisateur_id_location_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_location_roles
    ADD CONSTRAINT user_location_roles_utilisateur_id_location_id_key UNIQUE (utilisateur_id, location_id);


--
-- Name: user_sessions user_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_sessions
    ADD CONSTRAINT user_sessions_pkey PRIMARY KEY (id);


--
-- Name: utilisateurs utilisateurs_email_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.utilisateurs
    ADD CONSTRAINT utilisateurs_email_key UNIQUE (email);


--
-- Name: utilisateurs utilisateurs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.utilisateurs
    ADD CONSTRAINT utilisateurs_pkey PRIMARY KEY (id);


--
-- Name: utilisateurs utilisateurs_username_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.utilisateurs
    ADD CONSTRAINT utilisateurs_username_key UNIQUE (username);


--
-- Name: commissions_ventes_employe_facture_uniq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX commissions_ventes_employe_facture_uniq ON public.commissions_ventes USING btree (employe_id, facture_id);


--
-- Name: idx_acompte_app_acompte; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acompte_app_acompte ON public.acompte_applications USING btree (acompte_id);


--
-- Name: idx_acompte_app_facture; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acompte_app_facture ON public.acompte_applications USING btree (facture_id);


--
-- Name: idx_acompte_app_fourn_acompte; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acompte_app_fourn_acompte ON public.acompte_applications_fournisseur USING btree (acompte_id);


--
-- Name: idx_acompte_app_fourn_facture; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acompte_app_fourn_facture ON public.acompte_applications_fournisseur USING btree (facture_id);


--
-- Name: idx_acompte_app_fourn_paiement; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acompte_app_fourn_paiement ON public.acompte_applications_fournisseur USING btree (paiement_id);


--
-- Name: idx_acompte_app_paiement; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acompte_app_paiement ON public.acompte_applications USING btree (paiement_id);


--
-- Name: idx_acomptes_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acomptes_date ON public.acomptes_clients USING btree (date_acompte);


--
-- Name: idx_acomptes_facture_applique; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acomptes_facture_applique ON public.acomptes_clients USING btree (facture_id_applique);


--
-- Name: idx_acomptes_fourn_mouvement; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acomptes_fourn_mouvement ON public.acomptes_fournisseur USING btree (mouvement_caisse_id) WHERE (mouvement_caisse_id IS NOT NULL);


--
-- Name: idx_acomptes_fourn_restant; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acomptes_fourn_restant ON public.acomptes_fournisseur USING btree (tiers_id, statut) WHERE ((deleted_at IS NULL) AND (montant_restant > (0)::numeric));


--
-- Name: idx_acomptes_fourn_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acomptes_fourn_session ON public.acomptes_fournisseur USING btree (session_caisse_id) WHERE (session_caisse_id IS NOT NULL);


--
-- Name: idx_acomptes_fourn_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acomptes_fourn_statut ON public.acomptes_fournisseur USING btree (statut);


--
-- Name: idx_acomptes_fourn_tiers; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acomptes_fourn_tiers ON public.acomptes_fournisseur USING btree (tiers_id);


--
-- Name: idx_acomptes_magasin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acomptes_magasin ON public.acomptes_clients USING btree (magasin_id);


--
-- Name: idx_acomptes_restant; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acomptes_restant ON public.acomptes_clients USING btree (tiers_id, statut) WHERE ((deleted_at IS NULL) AND (montant_restant > (0)::numeric));


--
-- Name: idx_acomptes_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acomptes_session ON public.acomptes_clients USING btree (session_caisse_id);


--
-- Name: idx_acomptes_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acomptes_statut ON public.acomptes_clients USING btree (statut);


--
-- Name: idx_acomptes_tiers; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_acomptes_tiers ON public.acomptes_clients USING btree (tiers_id);


--
-- Name: idx_attachments_entity; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_attachments_entity ON public.attachments USING btree (entity_type, entity_id);


--
-- Name: idx_audit_action; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_audit_action ON public.audit_log USING btree (action);


--
-- Name: idx_audit_log_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_audit_log_created_at ON public.audit_log USING btree (created_at);


--
-- Name: idx_audit_log_table_name; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_audit_log_table_name ON public.audit_log USING btree (table_name);


--
-- Name: idx_audit_log_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_audit_log_user_id ON public.audit_log USING btree (user_id);


--
-- Name: idx_avoir_deleted; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_avoir_deleted ON public.factures_avoir USING btree (deleted_at);


--
-- Name: idx_avoir_facture; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_avoir_facture ON public.factures_avoir USING btree (facture_origine_id);


--
-- Name: idx_avoir_lignes_avoir; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_avoir_lignes_avoir ON public.facture_avoir_lignes USING btree (avoir_id);


--
-- Name: idx_avoir_tiers; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_avoir_tiers ON public.factures_avoir USING btree (tiers_id);


--
-- Name: idx_bl_deleted; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_bl_deleted ON public.bons_livraison USING btree (deleted_at);


--
-- Name: idx_bl_lignes_bl; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_bl_lignes_bl ON public.bon_livraison_lignes USING btree (bl_id);


--
-- Name: idx_bl_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_bl_statut ON public.bons_livraison USING btree (statut);


--
-- Name: idx_bl_tiers; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_bl_tiers ON public.bons_livraison USING btree (tiers_id);


--
-- Name: idx_ccl_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ccl_date ON public.compte_client_lignes USING btree (date_operation);


--
-- Name: idx_ccl_document; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ccl_document ON public.compte_client_lignes USING btree (document_id, type_operation);


--
-- Name: idx_ccl_tiers; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ccl_tiers ON public.compte_client_lignes USING btree (tiers_id);


--
-- Name: idx_ccl_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ccl_type ON public.compte_client_lignes USING btree (type_operation);


--
-- Name: idx_cfl_tiers; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_cfl_tiers ON public.compte_fournisseur_lignes USING btree (tiers_id);


--
-- Name: idx_cfl_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_cfl_type ON public.compte_fournisseur_lignes USING btree (type_operation);


--
-- Name: idx_commande_deleted; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commande_deleted ON public.commandes_fournisseur USING btree (deleted_at);


--
-- Name: idx_commande_lignes_commande; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commande_lignes_commande ON public.commande_lignes USING btree (commande_id);


--
-- Name: idx_commande_lignes_produit; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commande_lignes_produit ON public.commande_lignes USING btree (produit_id);


--
-- Name: idx_commande_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commande_statut ON public.commandes_fournisseur USING btree (statut);


--
-- Name: idx_commande_tiers; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commande_tiers ON public.commandes_fournisseur USING btree (tiers_id);


--
-- Name: idx_commissions_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commissions_date ON public.commissions_ventes USING btree (date_vente);


--
-- Name: idx_commissions_employe; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commissions_employe ON public.commissions_ventes USING btree (employe_id);


--
-- Name: idx_commissions_facture; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commissions_facture ON public.commissions_ventes USING btree (facture_id);


--
-- Name: idx_comp_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_comp_statut ON public.compensations USING btree (statut);


--
-- Name: idx_comp_tiers; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_comp_tiers ON public.compensations USING btree (tiers_id);


--
-- Name: idx_crm_date_rappel; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_date_rappel ON public.crm_interactions USING btree (date_rappel);


--
-- Name: idx_crm_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_statut ON public.crm_interactions USING btree (statut);


--
-- Name: idx_crm_taches_assigne; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_taches_assigne ON public.crm_taches USING btree (assigne_a);


--
-- Name: idx_crm_taches_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_taches_statut ON public.crm_taches USING btree (statut);


--
-- Name: idx_crm_taches_tiers; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_taches_tiers ON public.crm_taches USING btree (tiers_id);


--
-- Name: idx_crm_tiers_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_tiers_id ON public.crm_interactions USING btree (tiers_id);


--
-- Name: idx_crm_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_type ON public.crm_interactions USING btree (type);


--
-- Name: idx_demandes_created_by; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_demandes_created_by ON public.demandes_reapprovisionnement USING btree (created_by_user_id);


--
-- Name: idx_demandes_date_creation; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_demandes_date_creation ON public.demandes_reapprovisionnement USING btree (date_creation DESC);


--
-- Name: idx_demandes_depot; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_demandes_depot ON public.demandes_reapprovisionnement USING btree (depot_id);


--
-- Name: idx_demandes_depot_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_demandes_depot_statut ON public.demandes_reapprovisionnement USING btree (depot_id, statut);


--
-- Name: idx_demandes_history_demande; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_demandes_history_demande ON public.demandes_reapprovisionnement_history USING btree (demande_id);


--
-- Name: idx_demandes_history_timestamp; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_demandes_history_timestamp ON public.demandes_reapprovisionnement_history USING btree ("timestamp" DESC);


--
-- Name: idx_demandes_lignes_demande; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_demandes_lignes_demande ON public.demandes_reapprovisionnement_lignes USING btree (demande_id);


--
-- Name: idx_demandes_lignes_produit; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_demandes_lignes_produit ON public.demandes_reapprovisionnement_lignes USING btree (produit_id);


--
-- Name: idx_demandes_magasin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_demandes_magasin ON public.demandes_reapprovisionnement USING btree (magasin_id);


--
-- Name: idx_demandes_magasin_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_demandes_magasin_statut ON public.demandes_reapprovisionnement USING btree (magasin_id, statut);


--
-- Name: idx_demandes_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_demandes_statut ON public.demandes_reapprovisionnement USING btree (statut);


--
-- Name: idx_demandes_transfert; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_demandes_transfert ON public.demandes_reapprovisionnement USING btree (transfert_id);


--
-- Name: idx_depenses_categorie; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_depenses_categorie ON public.depenses USING btree (categorie_id);


--
-- Name: idx_depenses_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_depenses_date ON public.depenses USING btree (date_depense);


--
-- Name: idx_depenses_deleted_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_depenses_deleted_at ON public.depenses USING btree (deleted_at);


--
-- Name: idx_depenses_fournisseur; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_depenses_fournisseur ON public.depenses USING btree (tiers_id);


--
-- Name: idx_depenses_location; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_depenses_location ON public.depenses USING btree (location_id);


--
-- Name: idx_depenses_magasin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_depenses_magasin ON public.depenses USING btree (magasin_id);


--
-- Name: idx_depenses_methode; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_depenses_methode ON public.depenses USING btree (methode_paiement);


--
-- Name: idx_depenses_mouvement; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_depenses_mouvement ON public.depenses USING btree (mouvement_caisse_id);


--
-- Name: idx_depenses_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_depenses_session ON public.depenses USING btree (session_caisse_id);


--
-- Name: idx_devis_deleted; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_devis_deleted ON public.devis USING btree (deleted_at);


--
-- Name: idx_devis_lignes_devis; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_devis_lignes_devis ON public.devis_lignes USING btree (devis_id);


--
-- Name: idx_devis_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_devis_statut ON public.devis USING btree (statut);


--
-- Name: idx_devis_tiers; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_devis_tiers ON public.devis USING btree (tiers_id);


--
-- Name: idx_document_lignes_lookup; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_document_lignes_lookup ON public.document_lignes USING btree (document_type, document_id);


--
-- Name: idx_document_lignes_produit; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_document_lignes_produit ON public.document_lignes USING btree (produit_id);


--
-- Name: idx_ecriture_compte; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ecriture_compte ON public.ecritures_comptables USING btree (compte_id);


--
-- Name: idx_ecriture_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ecriture_date ON public.ecritures_comptables USING btree (date_ecriture);


--
-- Name: idx_ecriture_journal; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ecriture_journal ON public.ecritures_comptables USING btree (journal);


--
-- Name: idx_ecriture_piece; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ecriture_piece ON public.ecritures_comptables USING btree (piece_type, piece_id);


--
-- Name: idx_ecritures_tiers; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ecritures_tiers ON public.ecritures_comptables USING btree (tiers_id) WHERE (tiers_id IS NOT NULL);


--
-- Name: idx_employes_actif; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_employes_actif ON public.employes USING btree (actif);


--
-- Name: idx_employes_matricule; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_employes_matricule ON public.employes USING btree (matricule);


--
-- Name: idx_employes_utilisateur; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_employes_utilisateur ON public.employes USING btree (utilisateur_id);


--
-- Name: idx_facture_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facture_date ON public.factures USING btree (date_facture);


--
-- Name: idx_facture_deleted; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facture_deleted ON public.factures USING btree (deleted_at);


--
-- Name: idx_facture_echeance; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facture_echeance ON public.factures USING btree (date_echeance);


--
-- Name: idx_facture_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facture_statut ON public.factures USING btree (statut);


--
-- Name: idx_facture_tiers; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facture_tiers ON public.factures USING btree (tiers_id);


--
-- Name: idx_factures_avoir_appliquee; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_factures_avoir_appliquee ON public.factures_avoir USING btree (facture_appliquee_id);


--
-- Name: idx_factures_avoir_deleted_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_factures_avoir_deleted_at ON public.factures_avoir USING btree (deleted_at);


--
-- Name: idx_factures_bl_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_factures_bl_id ON public.factures USING btree (bl_id);


--
-- Name: idx_factures_devis_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_factures_devis_id ON public.factures USING btree (devis_id);


--
-- Name: idx_factures_magasin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_factures_magasin ON public.factures USING btree (magasin_id);


--
-- Name: idx_factures_tiers_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_factures_tiers_date ON public.factures USING btree (tiers_id, date_facture, id) WHERE (deleted_at IS NULL);


--
-- Name: idx_ff_commande; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ff_commande ON public.factures_fournisseur USING btree (commande_id);


--
-- Name: idx_ff_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ff_date ON public.factures_fournisseur USING btree (date_facture DESC);


--
-- Name: idx_ff_echeance; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ff_echeance ON public.factures_fournisseur USING btree (date_echeance);


--
-- Name: idx_ff_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ff_statut ON public.factures_fournisseur USING btree (statut);


--
-- Name: idx_ff_tiers; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ff_tiers ON public.factures_fournisseur USING btree (tiers_id);


--
-- Name: idx_inventaire_lignes_produit; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_inventaire_lignes_produit ON public.inventaire_lignes USING btree (produit_id);


--
-- Name: idx_inventaires_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_inventaires_created_at ON public.inventaires USING btree (created_at DESC);


--
-- Name: idx_magasins_code; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_magasins_code ON public.magasins USING btree (code);


--
-- Name: idx_magasins_location; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_magasins_location ON public.magasins USING btree (location_id);


--
-- Name: idx_mouvement_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mouvement_date ON public.mouvements_stock USING btree (date_mouvement);


--
-- Name: idx_mouvement_produit; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mouvement_produit ON public.mouvements_stock USING btree (produit_id);


--
-- Name: idx_mouvement_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mouvement_type ON public.mouvements_stock USING btree (type_mouvement);


--
-- Name: idx_mouvements_categorie; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mouvements_categorie ON public.mouvements_caisse USING btree (categorie);


--
-- Name: idx_mouvements_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mouvements_date ON public.mouvements_caisse USING btree (date_mouvement);


--
-- Name: idx_mouvements_location; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mouvements_location ON public.mouvements_stock USING btree (location_id);


--
-- Name: idx_mouvements_magasin_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mouvements_magasin_date ON public.mouvements_caisse USING btree (magasin_id, date_mouvement);


--
-- Name: idx_mouvements_reference; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mouvements_reference ON public.mouvements_caisse USING btree (reference_type, reference_id);


--
-- Name: idx_mouvements_session_caisse; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mouvements_session_caisse ON public.mouvements_caisse USING btree (session_caisse_id);


--
-- Name: idx_mouvements_session_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mouvements_session_date ON public.mouvements_caisse USING btree (session_caisse_id, date_mouvement);


--
-- Name: idx_mouvements_stock_produit_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mouvements_stock_produit_date ON public.mouvements_stock USING btree (produit_id, date_mouvement);


--
-- Name: idx_mouvements_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mouvements_type ON public.mouvements_caisse USING btree (type);


--
-- Name: idx_paiement_ff; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_paiement_ff ON public.paiements_fournisseur USING btree (facture_id);


--
-- Name: idx_paiements_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_paiements_date ON public.paiements USING btree (date_paiement);


--
-- Name: idx_paiements_date_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_paiements_date_id ON public.paiements USING btree (date_paiement, id);


--
-- Name: idx_paiements_facture; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_paiements_facture ON public.paiements USING btree (facture_id);


--
-- Name: idx_paiements_fourn_source; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_paiements_fourn_source ON public.paiements_fournisseur USING btree (source);


--
-- Name: idx_paiements_fournisseur_magasin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_paiements_fournisseur_magasin ON public.paiements_fournisseur USING btree (magasin_id);


--
-- Name: idx_paiements_magasin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_paiements_magasin ON public.paiements USING btree (magasin_id);


--
-- Name: idx_paiements_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_paiements_session ON public.paiements USING btree (session_caisse_id);


--
-- Name: idx_paiements_source; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_paiements_source ON public.paiements USING btree (source);


--
-- Name: idx_payroll_runs_periode; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_payroll_runs_periode ON public.payroll_runs USING btree (periode);


--
-- Name: idx_payslips_employe; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_payslips_employe ON public.payslips USING btree (employe_id);


--
-- Name: idx_payslips_run; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_payslips_run ON public.payslips USING btree (payroll_run_id);


--
-- Name: idx_produit_categorie; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_produit_categorie ON public.produits USING btree (categorie);


--
-- Name: idx_produit_fournisseur; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_produit_fournisseur ON public.produits USING btree (fournisseur_id);


--
-- Name: idx_produit_nom; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_produit_nom ON public.produits USING btree (nom);


--
-- Name: idx_produit_reference; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_produit_reference ON public.produits USING btree (reference);


--
-- Name: idx_produits_categorie_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_produits_categorie_trgm ON public.produits USING gin (COALESCE(categorie, ''::character varying) public.gin_trgm_ops);


--
-- Name: idx_produits_code_barre; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_produits_code_barre ON public.produits USING btree (code_barre);


--
-- Name: idx_produits_deleted_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_produits_deleted_at ON public.produits USING btree (deleted_at);


--
-- Name: idx_produits_description_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_produits_description_trgm ON public.produits USING gin (COALESCE(description, ''::text) public.gin_trgm_ops);


--
-- Name: idx_produits_image; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_produits_image ON public.produits USING btree (image_url) WHERE (image_url IS NOT NULL);


--
-- Name: idx_produits_nom_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_produits_nom_trgm ON public.produits USING gin (nom public.gin_trgm_ops);


--
-- Name: idx_produits_reference_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_produits_reference_trgm ON public.produits USING gin (reference public.gin_trgm_ops);


--
-- Name: idx_reception_lignes_reception; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_reception_lignes_reception ON public.reception_lignes USING btree (reception_id);


--
-- Name: idx_receptions_commande; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_receptions_commande ON public.receptions USING btree (commande_id);


--
-- Name: idx_receptions_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_receptions_date ON public.receptions USING btree (date_reception);


--
-- Name: idx_receptions_location; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_receptions_location ON public.receptions USING btree (location_id);


--
-- Name: idx_retour_lignes_facture_produit; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_retour_lignes_facture_produit ON public.retour_lignes USING btree (facture_id, produit_id);


--
-- Name: idx_retour_lignes_retour; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_retour_lignes_retour ON public.retour_lignes USING btree (retour_id);


--
-- Name: idx_retours_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_retours_statut ON public.retours USING btree (statut);


--
-- Name: idx_retours_tiers; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_retours_tiers ON public.retours USING btree (tiers_id);


--
-- Name: idx_sessions_cloturee_par; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_cloturee_par ON public.sessions_caisse USING btree (cloturee_par_user_id);


--
-- Name: idx_sessions_date_cloture; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_date_cloture ON public.sessions_caisse USING btree (date_cloture);


--
-- Name: idx_sessions_date_ouverture; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_date_ouverture ON public.sessions_caisse USING btree (date_ouverture);


--
-- Name: idx_sessions_expires; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_expires ON public.sessions USING btree (expires_at);


--
-- Name: idx_sessions_magasin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_magasin ON public.sessions_caisse USING btree (magasin_id);


--
-- Name: idx_sessions_ouverte_par; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_ouverte_par ON public.sessions_caisse USING btree (ouverte_par_user_id);


--
-- Name: idx_sessions_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_statut ON public.sessions_caisse USING btree (statut);


--
-- Name: idx_sessions_token; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_token ON public.sessions USING btree (token_hash);


--
-- Name: idx_sessions_une_ouverte_par_magasin; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_sessions_une_ouverte_par_magasin ON public.sessions_caisse USING btree (magasin_id) WHERE ((statut)::text = 'ouverte'::text);


--
-- Name: uq_sessions_caisse_cloture_cle; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_sessions_caisse_cloture_cle ON public.sessions_caisse USING btree (cloture_cle) WHERE (cloture_cle IS NOT NULL);


--
-- Name: idx_sessions_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_user ON public.sessions USING btree (utilisateur_id);


--
-- Name: idx_shifts_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_shifts_date ON public.shifts_employes USING btree (date_shift);


--
-- Name: idx_shifts_employe; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_shifts_employe ON public.shifts_employes USING btree (employe_id);


--
-- Name: idx_stock_location_location; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_stock_location_location ON public.stock_par_location USING btree (location_id);


--
-- Name: idx_stock_location_produit; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_stock_location_produit ON public.stock_par_location USING btree (produit_id);


--
-- Name: idx_stock_transfer_lignes_demande_ligne; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_stock_transfer_lignes_demande_ligne ON public.stock_transfer_lignes USING btree (demande_ligne_id);


--
-- Name: idx_stock_transfers_demande; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_stock_transfers_demande ON public.stock_transfers USING btree (demande_id);


--
-- Name: idx_tiers_code; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tiers_code ON public.tiers USING btree (code);


--
-- Name: idx_tiers_deleted_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tiers_deleted_at ON public.tiers USING btree (deleted_at);


--
-- Name: idx_tiers_est_client; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tiers_est_client ON public.tiers USING btree (est_client) WHERE (deleted_at IS NULL);


--
-- Name: idx_tiers_est_fournisseur; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tiers_est_fournisseur ON public.tiers USING btree (est_fournisseur) WHERE (deleted_at IS NULL);


--
-- Name: idx_tiers_nif; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tiers_nif ON public.tiers USING btree (nif) WHERE (nif IS NOT NULL);


--
-- Name: idx_tiers_raison_sociale; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tiers_raison_sociale ON public.tiers USING btree (raison_sociale);


--
-- Name: idx_transfer_destination; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_transfer_destination ON public.stock_transfers USING btree (location_destination_id);


--
-- Name: idx_transfer_source; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_transfer_source ON public.stock_transfers USING btree (location_source_id);


--
-- Name: idx_transfer_statut; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_transfer_statut ON public.stock_transfers USING btree (statut);


--
-- Name: idx_user_location_roles_location; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_location_roles_location ON public.user_location_roles USING btree (location_id);


--
-- Name: idx_user_location_roles_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_location_roles_user ON public.user_location_roles USING btree (utilisateur_id);


--
-- Name: ux_user_location_roles_defaut; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX ux_user_location_roles_defaut ON public.user_location_roles USING btree (utilisateur_id) WHERE est_defaut;


--
-- Name: idx_user_sessions_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_sessions_active ON public.user_sessions USING btree (utilisateur_id, is_active) WHERE (is_active = true);


--
-- Name: idx_user_sessions_token; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_sessions_token ON public.user_sessions USING btree (token_hash);


--
-- Name: idx_user_sessions_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_sessions_user ON public.user_sessions USING btree (utilisateur_id);


--
-- Name: idx_utilisateurs_email; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_utilisateurs_email ON public.utilisateurs USING btree (email);


--
-- Name: idx_utilisateurs_username; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_utilisateurs_username ON public.utilisateurs USING btree (username);


--
-- Name: uq_acomptes_fourn_idempotency; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_acomptes_fourn_idempotency ON public.acomptes_fournisseur USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL);


--
-- Name: uq_acomptes_idempotency; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_acomptes_idempotency ON public.acomptes_clients USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL);


--
-- Name: uq_inventaires_en_cours_par_emplacement; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_inventaires_en_cours_par_emplacement ON public.inventaires USING btree (location_id) WHERE ((statut)::text = 'en_cours'::text);


--
-- Name: uq_mouvements_idempotency; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_mouvements_idempotency ON public.mouvements_caisse USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL);


--
-- Name: uq_paiements_fourn_idempotency; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_paiements_fourn_idempotency ON public.paiements_fournisseur USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL);


--
-- Name: uq_paiements_idempotency; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_paiements_idempotency ON public.paiements USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL);


--
-- Name: acompte_applications trg_acompte_app_cap; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_acompte_app_cap AFTER INSERT OR UPDATE ON public.acompte_applications FOR EACH ROW EXECUTE FUNCTION public.enforce_acompte_application_cap();


--
-- Name: acompte_applications_fournisseur trg_acompte_fourn_cap; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_acompte_fourn_cap AFTER INSERT OR UPDATE ON public.acompte_applications_fournisseur FOR EACH ROW EXECUTE FUNCTION public.enforce_acompte_fournisseur_application_cap();


--
-- Name: acompte_applications_fournisseur trg_acompte_fourn_sync; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_acompte_fourn_sync AFTER INSERT OR DELETE OR UPDATE ON public.acompte_applications_fournisseur FOR EACH ROW EXECUTE FUNCTION public.sync_acompte_fournisseur_state();


--
-- Name: paiements trg_after_payment_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_after_payment_insert AFTER INSERT OR DELETE OR UPDATE ON public.paiements FOR EACH ROW EXECUTE FUNCTION public.update_facture_payment_status();


--
-- Name: factures trg_commission_vente; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_commission_vente AFTER INSERT ON public.factures FOR EACH ROW EXECUTE FUNCTION public.enregistrer_commission_vente();


--
-- Name: crm_interactions trg_crm_interactions_updated; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_crm_interactions_updated BEFORE UPDATE ON public.crm_interactions FOR EACH ROW EXECUTE FUNCTION public.update_crm_timestamp();


--
-- Name: crm_taches trg_crm_taches_updated; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_crm_taches_updated BEFORE UPDATE ON public.crm_taches FOR EACH ROW EXECUTE FUNCTION public.update_crm_timestamp();


--
-- Name: demandes_reapprovisionnement trg_demande_state_change; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_demande_state_change AFTER UPDATE ON public.demandes_reapprovisionnement FOR EACH ROW EXECUTE FUNCTION public.log_demande_state_change();


--
-- Name: ecritures_comptables trg_ecriture_period_lock; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_ecriture_period_lock BEFORE INSERT OR DELETE OR UPDATE ON public.ecritures_comptables FOR EACH ROW EXECUTE FUNCTION public.assert_ecriture_period_open();


--
-- Name: factures trg_facture_client_ecriture; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_facture_client_ecriture AFTER INSERT ON public.factures FOR EACH ROW EXECUTE FUNCTION public.create_ecritures_facture_client();


--
-- Name: factures_fournisseur trg_facture_fournisseur_ecriture; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_facture_fournisseur_ecriture AFTER INSERT ON public.factures_fournisseur FOR EACH ROW EXECUTE FUNCTION public.create_ecritures_facture_fournisseur();


--
-- Name: factures trg_facture_ht_ttc; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_facture_ht_ttc BEFORE INSERT OR UPDATE ON public.factures FOR EACH ROW EXECUTE FUNCTION public.update_facture_ht_ttc();


--
-- Name: mouvements_caisse trg_mouvement_append_only; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_mouvement_append_only BEFORE INSERT OR DELETE OR UPDATE ON public.mouvements_caisse FOR EACH ROW EXECUTE FUNCTION public.enforce_mouvement_append_only();


--
-- Name: mouvements_caisse trg_mouvement_magasin_coherence; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_mouvement_magasin_coherence BEFORE INSERT ON public.mouvements_caisse FOR EACH ROW EXECUTE FUNCTION public.enforce_mouvement_magasin_coherence();


--
-- Name: paiements trg_paiement_espece_mouvement; Type: TRIGGER; Schema: public; Owner: -
--

CREATE CONSTRAINT TRIGGER trg_paiement_espece_mouvement AFTER INSERT OR UPDATE OF methode_paiement, source, mouvement_caisse_id ON public.paiements DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.enforce_paiement_espece_mouvement();


--
-- Name: paiements_fournisseur trg_paiement_ff_iud; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_paiement_ff_iud AFTER INSERT OR DELETE OR UPDATE ON public.paiements_fournisseur FOR EACH ROW EXECUTE FUNCTION public.update_facture_fournisseur_payment_status();


--
-- Name: stock_par_location trg_stock_valeur_invariant; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_stock_valeur_invariant BEFORE INSERT OR UPDATE OF quantite, cmp, valeur_stock ON public.stock_par_location FOR EACH ROW EXECUTE FUNCTION public.enforce_stock_valeur_invariant();


--
-- Name: acompte_applications trg_sync_acompte_after_app; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_sync_acompte_after_app AFTER INSERT OR DELETE OR UPDATE ON public.acompte_applications FOR EACH ROW EXECUTE FUNCTION public.sync_acompte_after_application();


--
-- Name: stock_par_location trg_sync_cmp; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_sync_cmp AFTER UPDATE OF cmp ON public.stock_par_location FOR EACH ROW WHEN (((new.cmp IS DISTINCT FROM old.cmp) AND (new.cmp > (0)::numeric))) EXECUTE FUNCTION public.sync_cmp_to_produit();


--
-- Name: stock_transfers trg_sync_demande_transfer; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_sync_demande_transfer AFTER INSERT OR UPDATE ON public.stock_transfers FOR EACH ROW EXECUTE FUNCTION public.sync_demande_on_transfer_change();


--
-- Name: stock_par_location trg_sync_produits_stock; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_sync_produits_stock AFTER INSERT OR DELETE OR UPDATE ON public.stock_par_location FOR EACH ROW EXECUTE FUNCTION public.update_produits_stock_from_locations();


--
-- Name: tiers trg_tiers_code; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tiers_code BEFORE INSERT ON public.tiers FOR EACH ROW EXECUTE FUNCTION public.generate_tiers_code();


--
-- Name: bons_livraison update_bons_livraison_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_bons_livraison_updated_at BEFORE UPDATE ON public.bons_livraison FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: demandes_reapprovisionnement_lignes update_demandes_lignes_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_demandes_lignes_updated_at BEFORE UPDATE ON public.demandes_reapprovisionnement_lignes FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: demandes_reapprovisionnement update_demandes_reapprovisionnement_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_demandes_reapprovisionnement_updated_at BEFORE UPDATE ON public.demandes_reapprovisionnement FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: depenses update_depenses_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_depenses_updated_at BEFORE UPDATE ON public.depenses FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: devis update_devis_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_devis_updated_at BEFORE UPDATE ON public.devis FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: employes update_employes_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_employes_updated_at BEFORE UPDATE ON public.employes FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: factures_avoir update_factures_avoir_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_factures_avoir_updated_at BEFORE UPDATE ON public.factures_avoir FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: factures_fournisseur update_factures_fournisseur_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_factures_fournisseur_updated_at BEFORE UPDATE ON public.factures_fournisseur FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: inventaires update_inventaires_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_inventaires_updated_at BEFORE UPDATE ON public.inventaires FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: magasins update_magasins_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_magasins_updated_at BEFORE UPDATE ON public.magasins FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: mouvements_caisse update_mouvements_caisse_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_mouvements_caisse_updated_at BEFORE UPDATE ON public.mouvements_caisse FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: produits update_produits_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_produits_updated_at BEFORE UPDATE ON public.produits FOR EACH ROW EXECUTE FUNCTION public.produits_maj_updated_at();


--
-- Name: sessions_caisse update_sessions_caisse_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_sessions_caisse_updated_at BEFORE UPDATE ON public.sessions_caisse FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: stock_locations update_stock_locations_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_stock_locations_updated_at BEFORE UPDATE ON public.stock_locations FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: stock_par_location update_stock_par_location_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_stock_par_location_updated_at BEFORE UPDATE ON public.stock_par_location FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: tiers update_tiers_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_tiers_updated_at BEFORE UPDATE ON public.tiers FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: utilisateurs update_utilisateurs_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_utilisateurs_updated_at BEFORE UPDATE ON public.utilisateurs FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: acompte_applications acompte_applications_acompte_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acompte_applications
    ADD CONSTRAINT acompte_applications_acompte_id_fkey FOREIGN KEY (acompte_id) REFERENCES public.acomptes_clients(id) ON DELETE RESTRICT;


--
-- Name: acompte_applications acompte_applications_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acompte_applications
    ADD CONSTRAINT acompte_applications_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: acompte_applications acompte_applications_facture_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acompte_applications
    ADD CONSTRAINT acompte_applications_facture_id_fkey FOREIGN KEY (facture_id) REFERENCES public.factures(id) ON DELETE RESTRICT;


--
-- Name: acompte_applications_fournisseur acompte_applications_fournisseur_acompte_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acompte_applications_fournisseur
    ADD CONSTRAINT acompte_applications_fournisseur_acompte_id_fkey FOREIGN KEY (acompte_id) REFERENCES public.acomptes_fournisseur(id) ON DELETE RESTRICT;


--
-- Name: acompte_applications_fournisseur acompte_applications_fournisseur_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acompte_applications_fournisseur
    ADD CONSTRAINT acompte_applications_fournisseur_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: acompte_applications_fournisseur acompte_applications_fournisseur_facture_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acompte_applications_fournisseur
    ADD CONSTRAINT acompte_applications_fournisseur_facture_id_fkey FOREIGN KEY (facture_id) REFERENCES public.factures_fournisseur(id) ON DELETE RESTRICT;


--
-- Name: acompte_applications_fournisseur acompte_applications_fournisseur_paiement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acompte_applications_fournisseur
    ADD CONSTRAINT acompte_applications_fournisseur_paiement_id_fkey FOREIGN KEY (paiement_id) REFERENCES public.paiements_fournisseur(id) ON DELETE SET NULL;


--
-- Name: acompte_applications acompte_applications_paiement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acompte_applications
    ADD CONSTRAINT acompte_applications_paiement_id_fkey FOREIGN KEY (paiement_id) REFERENCES public.paiements(id) ON DELETE SET NULL;


--
-- Name: acomptes_clients acomptes_clients_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_clients
    ADD CONSTRAINT acomptes_clients_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: acomptes_clients acomptes_clients_facture_id_applique_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_clients
    ADD CONSTRAINT acomptes_clients_facture_id_applique_fkey FOREIGN KEY (facture_id_applique) REFERENCES public.factures(id) ON DELETE SET NULL;


--
-- Name: acomptes_clients acomptes_clients_magasin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_clients
    ADD CONSTRAINT acomptes_clients_magasin_id_fkey FOREIGN KEY (magasin_id) REFERENCES public.magasins(id) ON DELETE RESTRICT;


--
-- Name: acomptes_clients acomptes_clients_mouvement_caisse_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_clients
    ADD CONSTRAINT acomptes_clients_mouvement_caisse_id_fkey FOREIGN KEY (mouvement_caisse_id) REFERENCES public.mouvements_caisse(id) ON DELETE SET NULL;


--
-- Name: acomptes_clients acomptes_clients_rembourse_par_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_clients
    ADD CONSTRAINT acomptes_clients_rembourse_par_user_id_fkey FOREIGN KEY (rembourse_par_user_id) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: acomptes_clients acomptes_clients_session_caisse_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_clients
    ADD CONSTRAINT acomptes_clients_session_caisse_id_fkey FOREIGN KEY (session_caisse_id) REFERENCES public.sessions_caisse(id) ON DELETE SET NULL;


--
-- Name: acomptes_fournisseur acomptes_fournisseur_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_fournisseur
    ADD CONSTRAINT acomptes_fournisseur_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: acomptes_fournisseur acomptes_fournisseur_facture_id_applique_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_fournisseur
    ADD CONSTRAINT acomptes_fournisseur_facture_id_applique_fkey FOREIGN KEY (facture_id_applique) REFERENCES public.factures_fournisseur(id) ON DELETE SET NULL;


--
-- Name: acomptes_fournisseur acomptes_fournisseur_magasin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_fournisseur
    ADD CONSTRAINT acomptes_fournisseur_magasin_id_fkey FOREIGN KEY (magasin_id) REFERENCES public.magasins(id) ON DELETE SET NULL;


--
-- Name: acomptes_fournisseur acomptes_fournisseur_mouvement_caisse_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_fournisseur
    ADD CONSTRAINT acomptes_fournisseur_mouvement_caisse_id_fkey FOREIGN KEY (mouvement_caisse_id) REFERENCES public.mouvements_caisse(id) ON DELETE SET NULL;


--
-- Name: acomptes_fournisseur acomptes_fournisseur_rembourse_par_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_fournisseur
    ADD CONSTRAINT acomptes_fournisseur_rembourse_par_user_id_fkey FOREIGN KEY (rembourse_par_user_id) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: acomptes_fournisseur acomptes_fournisseur_session_caisse_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_fournisseur
    ADD CONSTRAINT acomptes_fournisseur_session_caisse_id_fkey FOREIGN KEY (session_caisse_id) REFERENCES public.sessions_caisse(id) ON DELETE SET NULL;


--
-- Name: attachments attachments_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attachments
    ADD CONSTRAINT attachments_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: bon_livraison_lignes bon_livraison_lignes_bl_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bon_livraison_lignes
    ADD CONSTRAINT bon_livraison_lignes_bl_id_fkey FOREIGN KEY (bl_id) REFERENCES public.bons_livraison(id) ON DELETE CASCADE;


--
-- Name: bon_livraison_lignes bon_livraison_lignes_produit_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bon_livraison_lignes
    ADD CONSTRAINT bon_livraison_lignes_produit_id_fkey FOREIGN KEY (produit_id) REFERENCES public.produits(id) ON DELETE SET NULL;


--
-- Name: bons_livraison bons_livraison_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bons_livraison
    ADD CONSTRAINT bons_livraison_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: bons_livraison bons_livraison_devis_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bons_livraison
    ADD CONSTRAINT bons_livraison_devis_id_fkey FOREIGN KEY (devis_id) REFERENCES public.devis(id) ON DELETE SET NULL;


--
-- Name: bons_livraison bons_livraison_facture_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bons_livraison
    ADD CONSTRAINT bons_livraison_facture_id_fkey FOREIGN KEY (facture_id) REFERENCES public.factures(id) ON DELETE SET NULL;


--
-- Name: bons_livraison bons_livraison_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bons_livraison
    ADD CONSTRAINT bons_livraison_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.stock_locations(id) ON DELETE SET NULL;


--
-- Name: bons_livraison bons_livraison_tiers_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bons_livraison
    ADD CONSTRAINT bons_livraison_tiers_id_fkey FOREIGN KEY (tiers_id) REFERENCES public.tiers(id) ON DELETE RESTRICT;


--
-- Name: categories_depenses categories_depenses_compte_comptable_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.categories_depenses
    ADD CONSTRAINT categories_depenses_compte_comptable_id_fkey FOREIGN KEY (compte_comptable_id) REFERENCES public.plan_comptable(id) ON DELETE SET NULL;


--
-- Name: commande_lignes commande_lignes_commande_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commande_lignes
    ADD CONSTRAINT commande_lignes_commande_id_fkey FOREIGN KEY (commande_id) REFERENCES public.commandes_fournisseur(id) ON DELETE CASCADE;


--
-- Name: commande_lignes commande_lignes_produit_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commande_lignes
    ADD CONSTRAINT commande_lignes_produit_id_fkey FOREIGN KEY (produit_id) REFERENCES public.produits(id) ON DELETE RESTRICT;


--
-- Name: commandes_fournisseur commandes_fournisseur_tiers_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commandes_fournisseur
    ADD CONSTRAINT commandes_fournisseur_tiers_id_fkey FOREIGN KEY (tiers_id) REFERENCES public.tiers(id) ON DELETE RESTRICT;


--
-- Name: commissions_ventes commissions_ventes_employe_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commissions_ventes
    ADD CONSTRAINT commissions_ventes_employe_id_fkey FOREIGN KEY (employe_id) REFERENCES public.employes(id) ON DELETE RESTRICT;


--
-- Name: commissions_ventes commissions_ventes_facture_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commissions_ventes
    ADD CONSTRAINT commissions_ventes_facture_id_fkey FOREIGN KEY (facture_id) REFERENCES public.factures(id) ON DELETE RESTRICT;


--
-- Name: compensations compensations_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.compensations
    ADD CONSTRAINT compensations_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: compensations compensations_ecriture_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.compensations
    ADD CONSTRAINT compensations_ecriture_id_fkey FOREIGN KEY (ecriture_id) REFERENCES public.ecritures_comptables(id) ON DELETE SET NULL;


--
-- Name: compensations compensations_tiers_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.compensations
    ADD CONSTRAINT compensations_tiers_id_fkey FOREIGN KEY (tiers_id) REFERENCES public.tiers(id) ON DELETE RESTRICT;


--
-- Name: compte_client_lignes compte_client_lignes_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.compte_client_lignes
    ADD CONSTRAINT compte_client_lignes_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: compte_fournisseur_lignes compte_fournisseur_lignes_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.compte_fournisseur_lignes
    ADD CONSTRAINT compte_fournisseur_lignes_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: compte_fournisseur_lignes compte_fournisseur_lignes_tiers_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.compte_fournisseur_lignes
    ADD CONSTRAINT compte_fournisseur_lignes_tiers_id_fkey FOREIGN KEY (tiers_id) REFERENCES public.tiers(id) ON DELETE RESTRICT;


--
-- Name: crm_interactions crm_interactions_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_interactions
    ADD CONSTRAINT crm_interactions_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id);


--
-- Name: crm_interactions crm_interactions_tiers_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_interactions
    ADD CONSTRAINT crm_interactions_tiers_id_fkey FOREIGN KEY (tiers_id) REFERENCES public.tiers(id) ON DELETE CASCADE;


--
-- Name: crm_taches crm_taches_assigne_a_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_taches
    ADD CONSTRAINT crm_taches_assigne_a_fkey FOREIGN KEY (assigne_a) REFERENCES public.utilisateurs(id);


--
-- Name: crm_taches crm_taches_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_taches
    ADD CONSTRAINT crm_taches_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id);


--
-- Name: crm_taches crm_taches_tiers_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_taches
    ADD CONSTRAINT crm_taches_tiers_id_fkey FOREIGN KEY (tiers_id) REFERENCES public.tiers(id) ON DELETE CASCADE;


--
-- Name: demandes_reapprovisionnement demandes_reapprovisionnement_closed_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement
    ADD CONSTRAINT demandes_reapprovisionnement_closed_by_user_id_fkey FOREIGN KEY (closed_by_user_id) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: demandes_reapprovisionnement demandes_reapprovisionnement_created_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement
    ADD CONSTRAINT demandes_reapprovisionnement_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: demandes_reapprovisionnement demandes_reapprovisionnement_decided_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement
    ADD CONSTRAINT demandes_reapprovisionnement_decided_by_user_id_fkey FOREIGN KEY (decided_by_user_id) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: demandes_reapprovisionnement demandes_reapprovisionnement_depot_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement
    ADD CONSTRAINT demandes_reapprovisionnement_depot_id_fkey FOREIGN KEY (depot_id) REFERENCES public.stock_locations(id) ON DELETE RESTRICT;


--
-- Name: demandes_reapprovisionnement demandes_reapprovisionnement_executed_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement
    ADD CONSTRAINT demandes_reapprovisionnement_executed_by_user_id_fkey FOREIGN KEY (executed_by_user_id) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: demandes_reapprovisionnement_history demandes_reapprovisionnement_history_demande_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement_history
    ADD CONSTRAINT demandes_reapprovisionnement_history_demande_id_fkey FOREIGN KEY (demande_id) REFERENCES public.demandes_reapprovisionnement(id) ON DELETE CASCADE;


--
-- Name: demandes_reapprovisionnement_history demandes_reapprovisionnement_history_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement_history
    ADD CONSTRAINT demandes_reapprovisionnement_history_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: demandes_reapprovisionnement_lignes demandes_reapprovisionnement_lignes_demande_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement_lignes
    ADD CONSTRAINT demandes_reapprovisionnement_lignes_demande_id_fkey FOREIGN KEY (demande_id) REFERENCES public.demandes_reapprovisionnement(id) ON DELETE CASCADE;


--
-- Name: demandes_reapprovisionnement_lignes demandes_reapprovisionnement_lignes_produit_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement_lignes
    ADD CONSTRAINT demandes_reapprovisionnement_lignes_produit_id_fkey FOREIGN KEY (produit_id) REFERENCES public.produits(id) ON DELETE RESTRICT;


--
-- Name: demandes_reapprovisionnement demandes_reapprovisionnement_magasin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement
    ADD CONSTRAINT demandes_reapprovisionnement_magasin_id_fkey FOREIGN KEY (magasin_id) REFERENCES public.stock_locations(id) ON DELETE RESTRICT;


--
-- Name: demandes_reapprovisionnement demandes_reapprovisionnement_transfert_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demandes_reapprovisionnement
    ADD CONSTRAINT demandes_reapprovisionnement_transfert_id_fkey FOREIGN KEY (transfert_id) REFERENCES public.stock_transfers(id) ON DELETE SET NULL;


--
-- Name: depenses depenses_categorie_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.depenses
    ADD CONSTRAINT depenses_categorie_id_fkey FOREIGN KEY (categorie_id) REFERENCES public.categories_depenses(id) ON DELETE RESTRICT;


--
-- Name: depenses depenses_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.depenses
    ADD CONSTRAINT depenses_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: depenses depenses_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.depenses
    ADD CONSTRAINT depenses_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.stock_locations(id) ON DELETE SET NULL;


--
-- Name: depenses depenses_magasin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.depenses
    ADD CONSTRAINT depenses_magasin_id_fkey FOREIGN KEY (magasin_id) REFERENCES public.magasins(id) ON DELETE RESTRICT;


--
-- Name: depenses depenses_mouvement_caisse_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.depenses
    ADD CONSTRAINT depenses_mouvement_caisse_id_fkey FOREIGN KEY (mouvement_caisse_id) REFERENCES public.mouvements_caisse(id) ON DELETE SET NULL;


--
-- Name: depenses depenses_session_caisse_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.depenses
    ADD CONSTRAINT depenses_session_caisse_id_fkey FOREIGN KEY (session_caisse_id) REFERENCES public.sessions_caisse(id) ON DELETE SET NULL;


--
-- Name: depenses depenses_tiers_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.depenses
    ADD CONSTRAINT depenses_tiers_id_fkey FOREIGN KEY (tiers_id) REFERENCES public.tiers(id) ON DELETE SET NULL;


--
-- Name: devis devis_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.devis
    ADD CONSTRAINT devis_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: devis devis_facture_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.devis
    ADD CONSTRAINT devis_facture_id_fkey FOREIGN KEY (facture_id) REFERENCES public.factures(id) ON DELETE SET NULL;


--
-- Name: devis_lignes devis_lignes_devis_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.devis_lignes
    ADD CONSTRAINT devis_lignes_devis_id_fkey FOREIGN KEY (devis_id) REFERENCES public.devis(id) ON DELETE CASCADE;


--
-- Name: devis_lignes devis_lignes_produit_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.devis_lignes
    ADD CONSTRAINT devis_lignes_produit_id_fkey FOREIGN KEY (produit_id) REFERENCES public.produits(id) ON DELETE SET NULL;


--
-- Name: devis devis_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.devis
    ADD CONSTRAINT devis_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.stock_locations(id) ON DELETE SET NULL;


--
-- Name: devis devis_tiers_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.devis
    ADD CONSTRAINT devis_tiers_id_fkey FOREIGN KEY (tiers_id) REFERENCES public.tiers(id) ON DELETE RESTRICT;


--
-- Name: document_lignes document_lignes_parent_ligne_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.document_lignes
    ADD CONSTRAINT document_lignes_parent_ligne_id_fkey FOREIGN KEY (parent_ligne_id) REFERENCES public.document_lignes(id) ON DELETE SET NULL;


--
-- Name: document_lignes document_lignes_produit_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.document_lignes
    ADD CONSTRAINT document_lignes_produit_id_fkey FOREIGN KEY (produit_id) REFERENCES public.produits(id) ON DELETE SET NULL;


--
-- Name: ecritures_comptables ecritures_comptables_compte_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ecritures_comptables
    ADD CONSTRAINT ecritures_comptables_compte_id_fkey FOREIGN KEY (compte_id) REFERENCES public.plan_comptable(id) ON DELETE RESTRICT;


--
-- Name: ecritures_comptables ecritures_comptables_tiers_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ecritures_comptables
    ADD CONSTRAINT ecritures_comptables_tiers_id_fkey FOREIGN KEY (tiers_id) REFERENCES public.tiers(id);


--
-- Name: employes employes_utilisateur_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.employes
    ADD CONSTRAINT employes_utilisateur_id_fkey FOREIGN KEY (utilisateur_id) REFERENCES public.utilisateurs(id) ON DELETE CASCADE;


--
-- Name: facture_avoir_lignes facture_avoir_lignes_avoir_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facture_avoir_lignes
    ADD CONSTRAINT facture_avoir_lignes_avoir_id_fkey FOREIGN KEY (avoir_id) REFERENCES public.factures_avoir(id) ON DELETE CASCADE;


--
-- Name: facture_avoir_lignes facture_avoir_lignes_produit_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facture_avoir_lignes
    ADD CONSTRAINT facture_avoir_lignes_produit_id_fkey FOREIGN KEY (produit_id) REFERENCES public.produits(id) ON DELETE SET NULL;


--
-- Name: facture_fournisseur_lignes facture_fournisseur_lignes_facture_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facture_fournisseur_lignes
    ADD CONSTRAINT facture_fournisseur_lignes_facture_id_fkey FOREIGN KEY (facture_id) REFERENCES public.factures_fournisseur(id) ON DELETE CASCADE;


--
-- Name: facture_fournisseur_lignes facture_fournisseur_lignes_produit_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facture_fournisseur_lignes
    ADD CONSTRAINT facture_fournisseur_lignes_produit_id_fkey FOREIGN KEY (produit_id) REFERENCES public.produits(id) ON DELETE SET NULL;


--
-- Name: factures_avoir factures_avoir_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_avoir
    ADD CONSTRAINT factures_avoir_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: factures_avoir factures_avoir_facture_appliquee_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_avoir
    ADD CONSTRAINT factures_avoir_facture_appliquee_id_fkey FOREIGN KEY (facture_appliquee_id) REFERENCES public.factures(id) ON DELETE SET NULL;


--
-- Name: factures_avoir factures_avoir_facture_origine_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_avoir
    ADD CONSTRAINT factures_avoir_facture_origine_id_fkey FOREIGN KEY (facture_origine_id) REFERENCES public.factures(id) ON DELETE SET NULL;


--
-- Name: factures_avoir factures_avoir_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_avoir
    ADD CONSTRAINT factures_avoir_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.stock_locations(id) ON DELETE SET NULL;


--
-- Name: factures_avoir factures_avoir_retour_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_avoir
    ADD CONSTRAINT factures_avoir_retour_id_fkey FOREIGN KEY (retour_id) REFERENCES public.retours(id) ON DELETE SET NULL;


--
-- Name: factures_avoir factures_avoir_tiers_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_avoir
    ADD CONSTRAINT factures_avoir_tiers_id_fkey FOREIGN KEY (tiers_id) REFERENCES public.tiers(id) ON DELETE RESTRICT;


--
-- Name: factures factures_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures
    ADD CONSTRAINT factures_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: factures_fournisseur factures_fournisseur_commande_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_fournisseur
    ADD CONSTRAINT factures_fournisseur_commande_id_fkey FOREIGN KEY (commande_id) REFERENCES public.commandes_fournisseur(id) ON DELETE SET NULL;


--
-- Name: factures_fournisseur factures_fournisseur_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_fournisseur
    ADD CONSTRAINT factures_fournisseur_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: factures_fournisseur factures_fournisseur_reception_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_fournisseur
    ADD CONSTRAINT factures_fournisseur_reception_id_fkey FOREIGN KEY (reception_id) REFERENCES public.receptions(id) ON DELETE SET NULL;


--
-- Name: factures_fournisseur factures_fournisseur_tiers_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures_fournisseur
    ADD CONSTRAINT factures_fournisseur_tiers_id_fkey FOREIGN KEY (tiers_id) REFERENCES public.tiers(id) ON DELETE RESTRICT;


--
-- Name: factures factures_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures
    ADD CONSTRAINT factures_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.stock_locations(id) ON DELETE SET NULL;


--
-- Name: factures factures_magasin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures
    ADD CONSTRAINT factures_magasin_id_fkey FOREIGN KEY (magasin_id) REFERENCES public.magasins(id) ON DELETE RESTRICT;


--
-- Name: factures factures_modifie_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures
    ADD CONSTRAINT factures_modifie_par_fkey FOREIGN KEY (modifie_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: factures factures_tiers_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factures
    ADD CONSTRAINT factures_tiers_id_fkey FOREIGN KEY (tiers_id) REFERENCES public.tiers(id) ON DELETE RESTRICT;


--
-- Name: acomptes_clients fk_acomptes_clients_tiers_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_clients
    ADD CONSTRAINT fk_acomptes_clients_tiers_id FOREIGN KEY (tiers_id) REFERENCES public.tiers(id) ON DELETE RESTRICT;


--
-- Name: acomptes_fournisseur fk_acomptes_fournisseur_tiers_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.acomptes_fournisseur
    ADD CONSTRAINT fk_acomptes_fournisseur_tiers_id FOREIGN KEY (tiers_id) REFERENCES public.tiers(id) ON DELETE RESTRICT;


--
-- Name: compte_client_lignes fk_compte_client_lignes_tiers_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.compte_client_lignes
    ADD CONSTRAINT fk_compte_client_lignes_tiers_id FOREIGN KEY (tiers_id) REFERENCES public.tiers(id) ON DELETE RESTRICT;


--
-- Name: ecritures_comptables fk_ecritures_compte_numero; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ecritures_comptables
    ADD CONSTRAINT fk_ecritures_compte_numero FOREIGN KEY (compte_numero) REFERENCES public.plan_comptable(numero);


--
-- Name: mouvements_caisse fk_mouvements_caisse_session_caisse_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mouvements_caisse
    ADD CONSTRAINT fk_mouvements_caisse_session_caisse_id FOREIGN KEY (session_caisse_id) REFERENCES public.sessions_caisse(id) ON DELETE RESTRICT;


--
-- Name: mouvements_stock fk_mouvements_stock_produit_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mouvements_stock
    ADD CONSTRAINT fk_mouvements_stock_produit_id FOREIGN KEY (produit_id) REFERENCES public.produits(id) ON DELETE RESTRICT;


--
-- Name: paiements fk_paiements_facture_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.paiements
    ADD CONSTRAINT fk_paiements_facture_id FOREIGN KEY (facture_id) REFERENCES public.factures(id) ON DELETE RESTRICT;


--
-- Name: paiements_fournisseur fk_paiements_fournisseur_facture_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.paiements_fournisseur
    ADD CONSTRAINT fk_paiements_fournisseur_facture_id FOREIGN KEY (facture_id) REFERENCES public.factures_fournisseur(id) ON DELETE RESTRICT;


--
-- Name: inventaire_lignes inventaire_lignes_compte_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventaire_lignes
    ADD CONSTRAINT inventaire_lignes_compte_par_fkey FOREIGN KEY (compte_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: inventaire_lignes inventaire_lignes_inventaire_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventaire_lignes
    ADD CONSTRAINT inventaire_lignes_inventaire_id_fkey FOREIGN KEY (inventaire_id) REFERENCES public.inventaires(id) ON DELETE CASCADE;


--
-- Name: inventaire_lignes inventaire_lignes_mouvement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventaire_lignes
    ADD CONSTRAINT inventaire_lignes_mouvement_id_fkey FOREIGN KEY (mouvement_id) REFERENCES public.mouvements_stock(id) ON DELETE SET NULL;


--
-- Name: inventaire_lignes inventaire_lignes_produit_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventaire_lignes
    ADD CONSTRAINT inventaire_lignes_produit_id_fkey FOREIGN KEY (produit_id) REFERENCES public.produits(id) ON DELETE RESTRICT;


--
-- Name: inventaires inventaires_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventaires
    ADD CONSTRAINT inventaires_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: inventaires inventaires_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventaires
    ADD CONSTRAINT inventaires_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.stock_locations(id) ON DELETE RESTRICT;


--
-- Name: inventaires inventaires_valide_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventaires
    ADD CONSTRAINT inventaires_valide_par_fkey FOREIGN KEY (valide_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: magasins magasins_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.magasins
    ADD CONSTRAINT magasins_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.stock_locations(id) ON DELETE CASCADE;


--
-- Name: mouvements_caisse mouvements_caisse_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mouvements_caisse
    ADD CONSTRAINT mouvements_caisse_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: mouvements_caisse mouvements_caisse_magasin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mouvements_caisse
    ADD CONSTRAINT mouvements_caisse_magasin_id_fkey FOREIGN KEY (magasin_id) REFERENCES public.magasins(id) ON DELETE RESTRICT;


--
-- Name: mouvements_caisse mouvements_caisse_reversed_by_mouvement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mouvements_caisse
    ADD CONSTRAINT mouvements_caisse_reversed_by_mouvement_id_fkey FOREIGN KEY (reversed_by_mouvement_id) REFERENCES public.mouvements_caisse(id) ON DELETE SET NULL;


--
-- Name: mouvements_caisse mouvements_caisse_reverses_mouvement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mouvements_caisse
    ADD CONSTRAINT mouvements_caisse_reverses_mouvement_id_fkey FOREIGN KEY (reverses_mouvement_id) REFERENCES public.mouvements_caisse(id) ON DELETE SET NULL;


--
-- Name: mouvements_stock mouvements_stock_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mouvements_stock
    ADD CONSTRAINT mouvements_stock_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.stock_locations(id) ON DELETE SET NULL;


--
-- Name: mouvements_stock mouvements_stock_transfer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mouvements_stock
    ADD CONSTRAINT mouvements_stock_transfer_id_fkey FOREIGN KEY (transfer_id) REFERENCES public.stock_transfers(id) ON DELETE SET NULL;


--
-- Name: paiements paiements_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.paiements
    ADD CONSTRAINT paiements_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: paiements_fournisseur paiements_fournisseur_effectue_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.paiements_fournisseur
    ADD CONSTRAINT paiements_fournisseur_effectue_par_fkey FOREIGN KEY (effectue_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: paiements_fournisseur paiements_fournisseur_magasin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.paiements_fournisseur
    ADD CONSTRAINT paiements_fournisseur_magasin_id_fkey FOREIGN KEY (magasin_id) REFERENCES public.magasins(id) ON DELETE RESTRICT;


--
-- Name: paiements_fournisseur paiements_fournisseur_mouvement_caisse_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.paiements_fournisseur
    ADD CONSTRAINT paiements_fournisseur_mouvement_caisse_id_fkey FOREIGN KEY (mouvement_caisse_id) REFERENCES public.mouvements_caisse(id) ON DELETE SET NULL;


--
-- Name: paiements_fournisseur paiements_fournisseur_session_caisse_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.paiements_fournisseur
    ADD CONSTRAINT paiements_fournisseur_session_caisse_id_fkey FOREIGN KEY (session_caisse_id) REFERENCES public.sessions_caisse(id) ON DELETE SET NULL;


--
-- Name: paiements paiements_magasin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.paiements
    ADD CONSTRAINT paiements_magasin_id_fkey FOREIGN KEY (magasin_id) REFERENCES public.magasins(id) ON DELETE RESTRICT;


--
-- Name: paiements paiements_mouvement_caisse_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.paiements
    ADD CONSTRAINT paiements_mouvement_caisse_id_fkey FOREIGN KEY (mouvement_caisse_id) REFERENCES public.mouvements_caisse(id) ON DELETE SET NULL;


--
-- Name: paiements paiements_session_caisse_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.paiements
    ADD CONSTRAINT paiements_session_caisse_id_fkey FOREIGN KEY (session_caisse_id) REFERENCES public.sessions_caisse(id) ON DELETE SET NULL;


--
-- Name: payroll_runs payroll_runs_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payroll_runs
    ADD CONSTRAINT payroll_runs_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id);


--
-- Name: payroll_runs payroll_runs_valide_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payroll_runs
    ADD CONSTRAINT payroll_runs_valide_par_fkey FOREIGN KEY (valide_par) REFERENCES public.utilisateurs(id);


--
-- Name: payslips payslips_employe_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payslips
    ADD CONSTRAINT payslips_employe_id_fkey FOREIGN KEY (employe_id) REFERENCES public.employes(id) ON DELETE RESTRICT;


--
-- Name: payslips payslips_payroll_run_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payslips
    ADD CONSTRAINT payslips_payroll_run_id_fkey FOREIGN KEY (payroll_run_id) REFERENCES public.payroll_runs(id) ON DELETE CASCADE;


--
-- Name: produits produits_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.produits
    ADD CONSTRAINT produits_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: produits produits_modifie_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.produits
    ADD CONSTRAINT produits_modifie_par_fkey FOREIGN KEY (modifie_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: produits produits_tiers_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.produits
    ADD CONSTRAINT produits_tiers_id_fkey FOREIGN KEY (fournisseur_id) REFERENCES public.tiers(id) ON DELETE SET NULL;


--
-- Name: reception_lignes reception_lignes_produit_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reception_lignes
    ADD CONSTRAINT reception_lignes_produit_id_fkey FOREIGN KEY (produit_id) REFERENCES public.produits(id) ON DELETE RESTRICT;


--
-- Name: reception_lignes reception_lignes_reception_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reception_lignes
    ADD CONSTRAINT reception_lignes_reception_id_fkey FOREIGN KEY (reception_id) REFERENCES public.receptions(id) ON DELETE CASCADE;


--
-- Name: receptions receptions_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.receptions
    ADD CONSTRAINT receptions_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.stock_locations(id) ON DELETE SET NULL;


--
-- Name: receptions receptions_receptionne_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.receptions
    ADD CONSTRAINT receptions_receptionne_par_fkey FOREIGN KEY (receptionne_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: retour_lignes retour_lignes_facture_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.retour_lignes
    ADD CONSTRAINT retour_lignes_facture_id_fkey FOREIGN KEY (facture_id) REFERENCES public.factures(id) ON DELETE RESTRICT;


--
-- Name: retour_lignes retour_lignes_produit_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.retour_lignes
    ADD CONSTRAINT retour_lignes_produit_id_fkey FOREIGN KEY (produit_id) REFERENCES public.produits(id) ON DELETE RESTRICT;


--
-- Name: retour_lignes retour_lignes_retour_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.retour_lignes
    ADD CONSTRAINT retour_lignes_retour_id_fkey FOREIGN KEY (retour_id) REFERENCES public.retours(id) ON DELETE CASCADE;


--
-- Name: retours retours_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.retours
    ADD CONSTRAINT retours_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: retours retours_tiers_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.retours
    ADD CONSTRAINT retours_tiers_id_fkey FOREIGN KEY (tiers_id) REFERENCES public.tiers(id) ON DELETE RESTRICT;


--
-- Name: sessions_caisse sessions_caisse_cloturee_par_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions_caisse
    ADD CONSTRAINT sessions_caisse_cloturee_par_user_id_fkey FOREIGN KEY (cloturee_par_user_id) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: sessions_caisse sessions_caisse_magasin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions_caisse
    ADD CONSTRAINT sessions_caisse_magasin_id_fkey FOREIGN KEY (magasin_id) REFERENCES public.magasins(id) ON DELETE RESTRICT;


--
-- Name: sessions_caisse sessions_caisse_ouverte_par_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions_caisse
    ADD CONSTRAINT sessions_caisse_ouverte_par_user_id_fkey FOREIGN KEY (ouverte_par_user_id) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: sessions_caisse sessions_caisse_session_precedente_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions_caisse
    ADD CONSTRAINT sessions_caisse_session_precedente_id_fkey FOREIGN KEY (session_precedente_id) REFERENCES public.sessions_caisse(id) ON DELETE SET NULL;


--
-- Name: sessions_caisse sessions_caisse_utilisateur_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions_caisse
    ADD CONSTRAINT sessions_caisse_utilisateur_id_fkey FOREIGN KEY (utilisateur_id) REFERENCES public.utilisateurs(id) ON DELETE RESTRICT;


--
-- Name: sessions sessions_utilisateur_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_utilisateur_id_fkey FOREIGN KEY (utilisateur_id) REFERENCES public.utilisateurs(id) ON DELETE CASCADE;


--
-- Name: shifts_employes shifts_employes_employe_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.shifts_employes
    ADD CONSTRAINT shifts_employes_employe_id_fkey FOREIGN KEY (employe_id) REFERENCES public.employes(id) ON DELETE CASCADE;


--
-- Name: stock_locations stock_locations_responsable_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_locations
    ADD CONSTRAINT stock_locations_responsable_id_fkey FOREIGN KEY (responsable_id) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: stock_par_location stock_par_location_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_par_location
    ADD CONSTRAINT stock_par_location_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.stock_locations(id) ON DELETE CASCADE;


--
-- Name: stock_par_location stock_par_location_produit_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_par_location
    ADD CONSTRAINT stock_par_location_produit_id_fkey FOREIGN KEY (produit_id) REFERENCES public.produits(id) ON DELETE CASCADE;


--
-- Name: stock_transfer_lignes stock_transfer_lignes_demande_ligne_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_transfer_lignes
    ADD CONSTRAINT stock_transfer_lignes_demande_ligne_id_fkey FOREIGN KEY (demande_ligne_id) REFERENCES public.demandes_reapprovisionnement_lignes(id) ON DELETE SET NULL;


--
-- Name: stock_transfer_lignes stock_transfer_lignes_produit_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_transfer_lignes
    ADD CONSTRAINT stock_transfer_lignes_produit_id_fkey FOREIGN KEY (produit_id) REFERENCES public.produits(id) ON DELETE RESTRICT;


--
-- Name: stock_transfer_lignes stock_transfer_lignes_transfer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_transfer_lignes
    ADD CONSTRAINT stock_transfer_lignes_transfer_id_fkey FOREIGN KEY (transfer_id) REFERENCES public.stock_transfers(id) ON DELETE CASCADE;


--
-- Name: stock_transfers stock_transfers_cree_par_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_transfers
    ADD CONSTRAINT stock_transfers_cree_par_fkey FOREIGN KEY (cree_par) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Name: stock_transfers stock_transfers_demande_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_transfers
    ADD CONSTRAINT stock_transfers_demande_id_fkey FOREIGN KEY (demande_id) REFERENCES public.demandes_reapprovisionnement(id) ON DELETE SET NULL;


--
-- Name: stock_transfers stock_transfers_location_destination_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_transfers
    ADD CONSTRAINT stock_transfers_location_destination_id_fkey FOREIGN KEY (location_destination_id) REFERENCES public.stock_locations(id) ON DELETE RESTRICT;


--
-- Name: stock_transfers stock_transfers_location_source_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_transfers
    ADD CONSTRAINT stock_transfers_location_source_id_fkey FOREIGN KEY (location_source_id) REFERENCES public.stock_locations(id) ON DELETE RESTRICT;


--
-- Name: user_location_roles user_location_roles_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_location_roles
    ADD CONSTRAINT user_location_roles_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.stock_locations(id) ON DELETE CASCADE;


--
-- Name: user_location_roles user_location_roles_utilisateur_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_location_roles
    ADD CONSTRAINT user_location_roles_utilisateur_id_fkey FOREIGN KEY (utilisateur_id) REFERENCES public.utilisateurs(id) ON DELETE CASCADE;


--
-- Name: user_sessions user_sessions_utilisateur_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_sessions
    ADD CONSTRAINT user_sessions_utilisateur_id_fkey FOREIGN KEY (utilisateur_id) REFERENCES public.utilisateurs(id) ON DELETE CASCADE;


--
-- Name: utilisateurs utilisateurs_role_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.utilisateurs
    ADD CONSTRAINT utilisateurs_role_id_fkey FOREIGN KEY (role_id) REFERENCES public.roles(id);


--
-- Lot 08-G (migration 115) : une caisse (`magasins`) par emplacement « magasin »,
-- tenue à jour par trigger. Corps identique à la migration (contrôle 28-E).
--

CREATE UNIQUE INDEX magasins_location_id_key ON public.magasins USING btree (location_id);

CREATE FUNCTION public.sync_magasin_caisse() RETURNS trigger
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

CREATE TRIGGER trg_sync_magasin_caisse AFTER INSERT OR UPDATE OF code, nom, adresse, actif, location_type ON public.stock_locations FOR EACH ROW EXECUTE FUNCTION public.sync_magasin_caisse();


--
-- Lot 10-E (migration 116) : référence produit donnée quand elle est laissée vide.
--

CREATE SEQUENCE public.produit_reference_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Lot 07-A (migration 117) : la clé d'une vente comptoir est portée par sa facture.
--

CREATE UNIQUE INDEX uq_factures_cle_vente ON public.factures USING btree (cle_vente) WHERE (cle_vente IS NOT NULL);


--
-- Lot 09-A (migration 118) : une dépense ne s'enregistre qu'une fois.
--

CREATE UNIQUE INDEX uq_depenses_cle_saisie ON public.depenses USING btree (cle_saisie) WHERE (cle_saisie IS NOT NULL);


--
-- Lot 26-B (migration 119) : le journal d'audit ne s'écrit qu'en ajout.
--

CREATE FUNCTION public.audit_log_ajout_seul() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'Journal d''audit : ajout seul (% refusé)', TG_OP
    USING HINT = 'Une ligne du journal ne se modifie ni ne s''efface.';
END;
$$;

CREATE TRIGGER trg_audit_log_ajout_seul BEFORE DELETE OR UPDATE ON public.audit_log FOR EACH ROW EXECUTE FUNCTION public.audit_log_ajout_seul();

CREATE TRIGGER trg_audit_log_ajout_seul_vidage BEFORE TRUNCATE ON public.audit_log FOR EACH STATEMENT EXECUTE FUNCTION public.audit_log_ajout_seul();


--
-- Lot 26-A1 (migration 120) : une ligne de journal dit le geste entier.
--

CREATE INDEX idx_audit_log_document_numero ON public.audit_log USING btree (document_numero) WHERE (document_numero IS NOT NULL);

CREATE INDEX idx_audit_log_table_record ON public.audit_log USING btree (table_name, record_id);


--
-- Lot 10-A/2 (migration 122) : le stock d'un produit n'a plus qu'une source.
-- (121, reprise du stock fantôme, n'écrit que des données.)
--

CREATE FUNCTION public.produits_stock_verrou() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF COALESCE(NEW.stock, 0) <> 0 THEN
      RAISE EXCEPTION 'Stock d''un produit : il entre par un mouvement à un emplacement, pas à la création (produit %).', NEW.reference
        USING ERRCODE = 'check_violation',
              HINT = 'Créer le produit à 0, puis un mouvement « Stock initial » à un emplacement.';
    END IF;
  ELSIF NEW.stock IS DISTINCT FROM OLD.stock THEN
    RAISE EXCEPTION 'Stock d''un produit : il change par un mouvement à un emplacement, jamais directement (produit %).', NEW.reference
      USING ERRCODE = 'check_violation',
            HINT = 'Passer par stock_par_location (vente, réception, transfert, ajustement).';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_produits_stock_verrou BEFORE INSERT OR UPDATE OF stock ON public.produits FOR EACH ROW EXECUTE FUNCTION public.produits_stock_verrou();

CREATE FUNCTION public.sync_produits_stock_emplacement() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE produits p
  SET stock = stock_vendable(p.id)
  WHERE p.id IN (SELECT produit_id FROM stock_par_location WHERE location_id = NEW.id);
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_sync_produits_stock_emplacement AFTER UPDATE OF actif ON public.stock_locations FOR EACH ROW WHEN ((old.actif IS DISTINCT FROM new.actif)) EXECUTE FUNCTION public.sync_produits_stock_emplacement();


--
-- Lot 12-C (migration 123) : gestes de comptage d'inventaire, par compteur, clé unique.
--

CREATE TABLE public.inventaire_comptages (
    id integer NOT NULL,
    ligne_id integer NOT NULL,
    utilisateur_id integer,
    quantite integer NOT NULL,
    mode text NOT NULL,
    cle_client character varying(80),
    cree_le timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT inventaire_comptages_mode_check CHECK ((mode = ANY (ARRAY['fixer'::text, 'ajouter'::text]))),
    CONSTRAINT inventaire_comptages_quantite_check CHECK (((quantite >= 0) AND ((mode = 'fixer'::text) OR (quantite > 0))))
);

COMMENT ON TABLE public.inventaire_comptages IS 'Gestes de comptage d''inventaire (lot 12-C) : par compteur, dernière saisie + ajouts suivants ; clé unique contre le double scan.';

CREATE SEQUENCE public.inventaire_comptages_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.inventaire_comptages_id_seq OWNED BY public.inventaire_comptages.id;

ALTER TABLE ONLY public.inventaire_comptages ALTER COLUMN id SET DEFAULT nextval('public.inventaire_comptages_id_seq'::regclass);

ALTER TABLE ONLY public.inventaire_comptages
    ADD CONSTRAINT inventaire_comptages_pkey PRIMARY KEY (id);

CREATE UNIQUE INDEX uq_inventaire_comptages_cle ON public.inventaire_comptages USING btree (cle_client) WHERE (cle_client IS NOT NULL);

CREATE INDEX idx_inventaire_comptages_ligne ON public.inventaire_comptages USING btree (ligne_id, utilisateur_id, id);

ALTER TABLE ONLY public.inventaire_comptages
    ADD CONSTRAINT inventaire_comptages_ligne_id_fkey FOREIGN KEY (ligne_id) REFERENCES public.inventaire_lignes(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.inventaire_comptages
    ADD CONSTRAINT inventaire_comptages_utilisateur_id_fkey FOREIGN KEY (utilisateur_id) REFERENCES public.utilisateurs(id) ON DELETE SET NULL;


--
-- Lot 15-C (migration 126) : chaque mouvement de stock garde sa valeur.
--

COMMENT ON COLUMN public.mouvements_stock.valeur IS
  'Variation de la valeur du stock du site causée par ce mouvement (signée), lot 15-C. NULL : mouvement antérieur ou sans variation enregistrée.';
COMMENT ON COLUMN public.mouvements_stock.cout_unitaire IS
  'Valeur / quantité, arrondie (lot 15-C).';
COMMENT ON COLUMN public.mouvements_stock.cmp_apres IS
  'Coût moyen (CMP) du site après ce mouvement (lot 15-C).';
COMMENT ON COLUMN public.mouvements_stock.utilisateur_id IS
  'Auteur du geste quand l''application le connaît (réglage transactionnel hitek.acteur_id), sans clé étrangère : un compte supprimé garde ses mouvements.';

CREATE TABLE public.stock_valeur_ouverture (
    produit_id integer NOT NULL,
    location_id integer NOT NULL,
    quantite integer NOT NULL,
    valeur numeric(15,2) NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT stock_valeur_ouverture_pkey PRIMARY KEY (produit_id, location_id)
);

COMMENT ON TABLE public.stock_valeur_ouverture IS
  'Valeur de chaque ligne de stock au passage du lot 15-C : ouverture + somme des valeurs des mouvements = valeur_stock (contrôle de verifier-base.mjs).';

CREATE OR REPLACE FUNCTION public.noter_valeur_en_attente() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_produit integer := COALESCE(NEW.produit_id, OLD.produit_id);
  v_location integer := COALESCE(NEW.location_id, OLD.location_id);
  dq integer := COALESCE(NEW.quantite, 0) - COALESCE(OLD.quantite, 0);
  dv numeric := COALESCE(NEW.valeur_stock, 0) - COALESCE(OLD.valeur_stock, 0);
  cle text;
  attente jsonb;
  courant jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    dq := -COALESCE(OLD.quantite, 0);
    dv := -COALESCE(OLD.valeur_stock, 0);
  ELSIF TG_OP = 'INSERT' THEN
    dq := COALESCE(NEW.quantite, 0);
    dv := COALESCE(NEW.valeur_stock, 0);
  END IF;
  IF dq = 0 AND dv = 0 THEN
    RETURN NULL;
  END IF;
  cle := v_produit || ':' || v_location;
  attente := COALESCE(NULLIF(current_setting('hitek.valeur_en_attente', true), '')::jsonb, '{}'::jsonb);
  courant := COALESCE(attente -> cle, '[0, 0]'::jsonb);
  attente := jsonb_set(
    attente, ARRAY[cle],
    jsonb_build_array((courant ->> 0)::integer + dq, (courant ->> 1)::numeric + dv)
  );
  PERFORM set_config('hitek.valeur_en_attente', attente::text, true);
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_stock_valeur_en_attente
  AFTER INSERT OR DELETE OR UPDATE ON public.stock_par_location
  FOR EACH ROW EXECUTE FUNCTION public.noter_valeur_en_attente();

CREATE OR REPLACE FUNCTION public.valoriser_mouvement() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  cle text;
  attente jsonb;
  courant jsonb;
  pq integer;
  pv numeric;
  part numeric;
  acteur text;
BEGIN
  acteur := current_setting('hitek.acteur_id', true);
  IF NEW.utilisateur_id IS NULL AND acteur ~ '^[0-9]{1,9}$' THEN
    NEW.utilisateur_id := acteur::integer;
  END IF;

  IF NEW.valeur IS NOT NULL OR NEW.location_id IS NULL OR NEW.produit_id IS NULL THEN
    RETURN NEW;
  END IF;

  cle := NEW.produit_id || ':' || NEW.location_id;
  attente := NULLIF(current_setting('hitek.valeur_en_attente', true), '')::jsonb;
  courant := attente -> cle;
  IF courant IS NULL THEN
    RETURN NEW;
  END IF;
  pq := (courant ->> 0)::integer;
  pv := (courant ->> 1)::numeric;

  IF NEW.quantite = pq THEN
    part := pv;
    attente := attente - cle;
  ELSIF pq <> 0 AND NEW.quantite <> 0 AND sign(NEW.quantite) = sign(pq) AND abs(NEW.quantite) < abs(pq) THEN
    part := round(pv * NEW.quantite / pq, 2);
    attente := jsonb_set(attente, ARRAY[cle], jsonb_build_array(pq - NEW.quantite, pv - part));
  ELSE
    -- La quantité ne correspond pas à la variation en attente : on ne devine pas.
    RETURN NEW;
  END IF;

  PERFORM set_config('hitek.valeur_en_attente', attente::text, true);
  NEW.valeur := round(part, 2);
  IF NEW.quantite <> 0 THEN
    NEW.cout_unitaire := round(abs(part) / abs(NEW.quantite), 2);
  END IF;
  SELECT spl.cmp INTO NEW.cmp_apres
  FROM public.stock_par_location spl
  WHERE spl.produit_id = NEW.produit_id AND spl.location_id = NEW.location_id;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_mouvement_valeur
  BEFORE INSERT ON public.mouvements_stock
  FOR EACH ROW EXECUTE FUNCTION public.valoriser_mouvement();


--
-- Lot 12-D/1 (migration 127) : motif d'une correction de stock.
--

COMMENT ON COLUMN public.mouvements_stock.motif_code IS
  'Motif d''une correction de stock (lot 12-D) : casse, vol, perime, consommation, don (sorties), trouve (entrée), erreur, inventaire (validation d''un inventaire). NULL : mouvement qui n''est pas une correction, ou antérieur.';



--
-- Lot 03-B (migration 130) : une facture se compte en francs entiers.
--

CREATE FUNCTION public.facture_francs_entiers() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.total IS NOT DISTINCT FROM OLD.total THEN
    RETURN NEW;
  END IF;
  IF NEW.total <> trunc(NEW.total) THEN
    RAISE EXCEPTION 'Facture % : montant en centimes refusé (total %). Une facture se compte en francs entiers.',
      COALESCE(NEW.numero_facture, 'nouvelle'), NEW.total
      USING ERRCODE = 'HK422';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_facture_francs_entiers
  BEFORE INSERT OR UPDATE OF total ON public.factures
  FOR EACH ROW EXECUTE FUNCTION public.facture_francs_entiers();

CREATE FUNCTION public.ligne_facture_francs_entiers() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.total_ligne IS NOT DISTINCT FROM OLD.total_ligne THEN
    RETURN NEW;
  END IF;
  IF NEW.total_ligne <> trunc(NEW.total_ligne) THEN
    RAISE EXCEPTION 'Ligne de facture : montant en centimes refusé (%). Une facture se compte en francs entiers.',
      NEW.total_ligne
      USING ERRCODE = 'HK422';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_ligne_facture_francs_entiers
  BEFORE INSERT OR UPDATE OF total_ligne ON public.document_lignes
  FOR EACH ROW WHEN (NEW.document_type = 'facture')
  EXECUTE FUNCTION public.ligne_facture_francs_entiers();


--
-- Lot 02-A (migration 131) : livré cumulé par ligne de devis.
--

CREATE FUNCTION public.devis_livraison(p_devis_id integer, p_exclure_bl integer DEFAULT NULL, p_statuts text[] DEFAULT NULL)
RETURNS TABLE (devis_ligne_id integer, produit_id integer, quantite integer, livre integer)
LANGUAGE sql STABLE
AS $$
  WITH bons AS (
    SELECT b.id
      FROM bons_livraison b
     WHERE b.devis_id = p_devis_id
       AND b.deleted_at IS NULL
       AND b.statut <> 'annule'
       AND (p_exclure_bl IS NULL OR b.id <> p_exclure_bl)
       AND (p_statuts IS NULL OR b.statut::text = ANY (p_statuts))
  ),
  lie AS (
    SELECT l.parent_ligne_id AS ligne_id, SUM(COALESCE(l.quantite_livree, l.quantite))::integer AS qte
      FROM document_lignes l
      JOIN bons ON bons.id = l.document_id
     WHERE l.document_type = 'bl' AND l.parent_ligne_id IS NOT NULL
     GROUP BY l.parent_ligne_id
  ),
  non_lie AS (
    SELECT l.produit_id, SUM(COALESCE(l.quantite_livree, l.quantite))::integer AS qte
      FROM document_lignes l
      JOIN bons ON bons.id = l.document_id
     WHERE l.document_type = 'bl' AND l.parent_ligne_id IS NULL AND l.produit_id IS NOT NULL
     GROUP BY l.produit_id
  ),
  lignes AS (
    SELECT dl.id,
           dl.produit_id,
           dl.quantite,
           COALESCE(lie.qte, 0) AS livre_lie,
           COALESCE(nl.qte, 0) AS non_lie,
           GREATEST(dl.quantite - COALESCE(lie.qte, 0), 0) AS place,
           COALESCE(SUM(GREATEST(dl.quantite - COALESCE(lie.qte, 0), 0)) OVER (
             PARTITION BY dl.produit_id ORDER BY dl.id
             ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
           ), 0) AS place_avant,
           ROW_NUMBER() OVER (PARTITION BY dl.produit_id ORDER BY dl.id DESC) = 1 AS derniere
      FROM document_lignes dl
      LEFT JOIN lie ON lie.ligne_id = dl.id
      LEFT JOIN non_lie nl ON nl.produit_id = dl.produit_id
     WHERE dl.document_type = 'devis' AND dl.document_id = p_devis_id
  )
  SELECT lignes.id,
         lignes.produit_id,
         lignes.quantite,
         (lignes.livre_lie + CASE
            WHEN lignes.non_lie <= lignes.place_avant THEN 0
            WHEN lignes.derniere THEN lignes.non_lie - lignes.place_avant
            ELSE LEAST(lignes.place, lignes.non_lie - lignes.place_avant)
          END)::integer
    FROM lignes
   ORDER BY lignes.id;
$$;

COMMENT ON FUNCTION public.devis_livraison(integer, integer, text[]) IS
  'Lot 02-A : unités livrées (bons vivants) par ligne de devis ; lignes d''anciens bons non rattachées réparties par produit. Reste = quantite - livre.';


--
-- Lot 05-A/2 (migration 134) : chaque ligne de retour rend une ligne vendue.
--

CREATE INDEX idx_retour_lignes_document_ligne ON public.retour_lignes USING btree (document_ligne_id);

ALTER TABLE ONLY public.retour_lignes
    ADD CONSTRAINT retour_lignes_document_ligne_id_fkey FOREIGN KEY (document_ligne_id) REFERENCES public.document_lignes(id) ON DELETE RESTRICT;

COMMENT ON COLUMN public.retour_lignes.document_ligne_id IS
  'Lot 05-A/2 : la ligne de facture rendue. NULL pour une ligne d''avant le lot que le rattrapage n''a pas pu rattacher (même produit sur plusieurs lignes).';

CREATE FUNCTION public.retour_ligne_vendue() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.document_ligne_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM document_lignes dl
     WHERE dl.id = NEW.document_ligne_id
       AND dl.document_type = 'facture'
       AND dl.document_id = NEW.facture_id
       AND dl.produit_id = NEW.produit_id
  ) THEN
    RAISE EXCEPTION 'Une ligne de retour rend une ligne de sa facture, du même produit.'
      USING ERRCODE = 'HK422';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_retour_ligne_vendue
  BEFORE INSERT OR UPDATE OF document_ligne_id, facture_id, produit_id ON public.retour_lignes
  FOR EACH ROW EXECUTE FUNCTION public.retour_ligne_vendue();

CREATE FUNCTION public.retours_par_ligne(
  p_facture_id integer,
  p_exclure_retour integer DEFAULT NULL
)
RETURNS TABLE (ligne_id integer, produit_id integer, quantite integer, prix_unitaire numeric, total_ligne numeric, rendu integer)
LANGUAGE sql STABLE
AS $$
  WITH rl AS (
    SELECT l.document_ligne_id, l.produit_id, l.quantite
      FROM retour_lignes l
      JOIN retours r ON r.id = l.retour_id
     WHERE l.facture_id = p_facture_id
       AND r.statut IS DISTINCT FROM 'annule'
       AND (p_exclure_retour IS NULL OR r.id <> p_exclure_retour)
  ),
  lie AS (
    SELECT rl.document_ligne_id AS ligne_id, SUM(rl.quantite)::integer AS qte
      FROM rl
     WHERE rl.document_ligne_id IS NOT NULL
     GROUP BY rl.document_ligne_id
  ),
  non_lie AS (
    SELECT rl.produit_id, SUM(rl.quantite)::integer AS qte
      FROM rl
     WHERE rl.document_ligne_id IS NULL
     GROUP BY rl.produit_id
  ),
  lignes AS (
    SELECT dl.id,
           dl.produit_id,
           dl.quantite,
           dl.prix_unitaire,
           dl.total_ligne,
           COALESCE(lie.qte, 0) AS rendu_lie,
           COALESCE(nl.qte, 0) AS non_lie,
           GREATEST(dl.quantite - COALESCE(lie.qte, 0), 0) AS place,
           COALESCE(SUM(GREATEST(dl.quantite - COALESCE(lie.qte, 0), 0)) OVER (
             PARTITION BY dl.produit_id ORDER BY dl.id
             ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
           ), 0) AS place_avant,
           ROW_NUMBER() OVER (PARTITION BY dl.produit_id ORDER BY dl.id DESC) = 1 AS derniere
      FROM document_lignes dl
      LEFT JOIN lie ON lie.ligne_id = dl.id
      LEFT JOIN non_lie nl ON nl.produit_id = dl.produit_id
     WHERE dl.document_type = 'facture'
       AND dl.document_id = p_facture_id
  )
  SELECT lignes.id,
         lignes.produit_id,
         lignes.quantite,
         lignes.prix_unitaire,
         lignes.total_ligne,
         (lignes.rendu_lie + CASE
            WHEN lignes.non_lie <= lignes.place_avant THEN 0
            WHEN lignes.derniere THEN lignes.non_lie - lignes.place_avant
            ELSE LEAST(lignes.place, lignes.non_lie - lignes.place_avant)
          END)::integer
    FROM lignes
   ORDER BY lignes.id;
$$;

COMMENT ON FUNCTION public.retours_par_ligne(integer, integer) IS
  'Lot 05-A/2 : unités rendues (retours non annulés) par ligne d''une facture (une ligne sans produit ne se rend pas : 0) ; lignes de retours d''avant non rattachées réparties par produit. Reste = quantite - rendu.';


--
-- Lot 19-A (migration 135) : une dette ne disparaît pas avec son contact.
--

COMMENT ON COLUMN public.tiers.archive_le IS
  'Lot 19-A : date d''archivage. Archivé = absent des listes et des recherches de contacts ; fiche, compte, paiements et « Crédit clients » le gardent.';

CREATE FUNCTION public.tiers_pieces(p_tiers_id integer)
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


--
-- Lot 04-A (migration 136) : un seul solde client, juste partout.
--

ALTER TABLE ONLY public.acomptes_clients
    ADD CONSTRAINT acomptes_clients_avoir_id_fkey FOREIGN KEY (avoir_id) REFERENCES public.factures_avoir(id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX ux_acomptes_clients_avoir ON public.acomptes_clients USING btree (avoir_id) WHERE (avoir_id IS NOT NULL);

COMMENT ON COLUMN public.acomptes_clients.avoir_id IS
  'Lot 04-A : avoir dont cet acompte est le reste après imputation (« Issu de l''avoir … »). Au relevé, l''avoir porte le crédit ; cet acompte n''en est que le reste à utiliser.';

CREATE VIEW public.soldes_clients AS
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

COMMENT ON FUNCTION public.calculer_solde_client(integer) IS
  'Lot 04-A : solde client de la vue soldes_clients (reste dû − acomptes − avoirs à utiliser).';

CREATE FUNCTION public.mouvements_client(p_tiers_id integer)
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


--
-- Lot 05-B (migration 137) : rembourser ce qui est payé, déduire ce qui est dû.
--

COMMENT ON COLUMN public.factures_avoir.montant_impute IS
  'Lot 05-B : part de l''avoir déduite de factures (paiements d''origine « avoir », avoir_id = cet avoir). Reste = total − imputé − remboursé.';

COMMENT ON COLUMN public.factures_avoir.montant_rembourse IS
  'Lot 05-B : part de l''avoir rendue en argent au client (une ligne REMB-<numéro> au compte client par remboursement, journal d''audit « rembourser »).';

ALTER TABLE ONLY public.factures_avoir
    ADD CONSTRAINT factures_avoir_montants_utilises CHECK (
        montant_impute >= 0 AND montant_rembourse >= 0 AND montant_impute + montant_rembourse <= total
      );

ALTER TABLE ONLY public.paiements
    ADD CONSTRAINT paiements_avoir_id_fkey FOREIGN KEY (avoir_id) REFERENCES public.factures_avoir(id) ON DELETE RESTRICT;

CREATE INDEX idx_paiements_avoir ON public.paiements USING btree (avoir_id) WHERE (avoir_id IS NOT NULL);

COMMENT ON COLUMN public.paiements.avoir_id IS
  'Lot 05-B : avoir déduit de la facture (origine et mode « avoir ») — pas un encaissement : ni caisse, ni reçu, ni statistiques d''encaissement.';

ALTER TABLE ONLY public.paiements
    ADD CONSTRAINT chk_paiement_avoir CHECK (
        (((source)::text = 'avoir') = (avoir_id IS NOT NULL))
        AND (((methode_paiement)::text = 'avoir') = ((source)::text = 'avoir'))
        AND (((source)::text <> 'avoir') OR (session_caisse_id IS NULL AND mouvement_caisse_id IS NULL))
      );

CREATE FUNCTION public.argent_recu_facture(p_facture_id integer) RETURNS numeric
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


--
-- Lot 05-D (migration 138) : ventes_nettes, seule définition du chiffre
-- d'affaires et de la marge (lignes de facture moins lignes d'avoir).
--

CREATE VIEW public.ventes_nettes AS
 SELECT 'facture'::text AS origine,
    f.id AS piece_id,
    (f.numero_facture)::text AS numero,
    f.id AS facture_id,
    (f.date_facture)::date AS jour,
    f.tiers_id,
    f.location_id,
    dl.id AS ligne_id,
    dl.produit_id,
    (dl.quantite)::numeric AS quantite,
    dl.total_ligne AS montant,
    ((dl.quantite)::numeric * COALESCE(dl.prix_achat_unitaire, (0)::numeric)) AS cout
   FROM (public.factures f
     JOIN public.document_lignes dl ON ((((dl.document_type)::text = 'facture'::text) AND (dl.document_id = f.id))))
  WHERE (((f.statut)::text <> 'annulee'::text) AND (f.deleted_at IS NULL))
UNION ALL
 SELECT 'facture'::text AS origine,
    f.id AS piece_id,
    (f.numero_facture)::text AS numero,
    f.id AS facture_id,
    (f.date_facture)::date AS jour,
    f.tiers_id,
    f.location_id,
    NULL::integer AS ligne_id,
    NULL::integer AS produit_id,
    (0)::numeric AS quantite,
    (f.total - COALESCE(( SELECT sum(dl.total_ligne) AS sum
           FROM public.document_lignes dl
          WHERE (((dl.document_type)::text = 'facture'::text) AND (dl.document_id = f.id))), (0)::numeric)) AS montant,
    (0)::numeric AS cout
   FROM public.factures f
  WHERE (((f.statut)::text <> 'annulee'::text) AND (f.deleted_at IS NULL))
UNION ALL
 SELECT 'avoir'::text AS origine,
    fa.id AS piece_id,
    (fa.numero_avoir)::text AS numero,
    fa.facture_origine_id AS facture_id,
    fa.date_avoir AS jour,
    fa.tiers_id,
    COALESCE(fa.location_id, fo.location_id) AS location_id,
    dl.id AS ligne_id,
    dl.produit_id,
        CASE
            WHEN ((fa.retour_id IS NOT NULL) AND (dl.produit_id IS NOT NULL)) THEN (- (dl.quantite)::numeric)
            ELSE (0)::numeric
        END AS quantite,
    (- dl.total_ligne) AS montant,
        CASE
            WHEN ((fa.retour_id IS NOT NULL) AND (dl.produit_id IS NOT NULL)) THEN (- round(((dl.quantite)::numeric * COALESCE(( SELECT pl.prix_achat_unitaire
               FROM public.document_lignes pl
              WHERE ((pl.id = dl.parent_ligne_id) AND ((pl.document_type)::text = 'facture'::text))), ( SELECT (sum(((ol.quantite)::numeric * COALESCE(ol.prix_achat_unitaire, (0)::numeric))) / (NULLIF(sum(ol.quantite), 0))::numeric)
               FROM public.document_lignes ol
              WHERE (((ol.document_type)::text = 'facture'::text) AND (ol.document_id = fa.facture_origine_id) AND (ol.produit_id = dl.produit_id))), (0)::numeric)), 2))
            ELSE (0)::numeric
        END AS cout
   FROM ((public.factures_avoir fa
     JOIN public.document_lignes dl ON ((((dl.document_type)::text = 'avoir'::text) AND (dl.document_id = fa.id))))
     LEFT JOIN public.factures fo ON ((fo.id = fa.facture_origine_id)))
  WHERE (((fa.statut)::text = ANY ((ARRAY['valide'::character varying, 'utilise'::character varying])::text[])) AND (fa.deleted_at IS NULL) AND ((fa.facture_origine_id IS NULL) OR (((fo.statut)::text <> 'annulee'::text) AND (fo.deleted_at IS NULL))))
UNION ALL
 SELECT 'avoir'::text AS origine,
    fa.id AS piece_id,
    (fa.numero_avoir)::text AS numero,
    fa.facture_origine_id AS facture_id,
    fa.date_avoir AS jour,
    fa.tiers_id,
    COALESCE(fa.location_id, fo.location_id) AS location_id,
    NULL::integer AS ligne_id,
    NULL::integer AS produit_id,
    (0)::numeric AS quantite,
    (- (fa.total - COALESCE(( SELECT sum(dl.total_ligne) AS sum
           FROM public.document_lignes dl
          WHERE (((dl.document_type)::text = 'avoir'::text) AND (dl.document_id = fa.id))), (0)::numeric))) AS montant,
    (0)::numeric AS cout
   FROM (public.factures_avoir fa
     LEFT JOIN public.factures fo ON ((fo.id = fa.facture_origine_id)))
  WHERE (((fa.statut)::text = ANY ((ARRAY['valide'::character varying, 'utilise'::character varying])::text[])) AND (fa.deleted_at IS NULL) AND ((fa.facture_origine_id IS NULL) OR (((fo.statut)::text <> 'annulee'::text) AND (fo.deleted_at IS NULL))));

COMMENT ON VIEW public.ventes_nettes IS
  'Lot 05-D : seule définition du chiffre d''affaires et de la marge. Lignes de facture (non annulée, non supprimée) et lignes d''avoir (validé ou utilisé, daté de son jour) en négatif, plus une ligne d''en-tête par pièce pour l''écart total − Σ lignes. Un avoir de retour rend la quantité et le coût de l''article revenu ; un avoir libre ne rend que son prix. Σ montant = Σ factures comptées − Σ avoirs comptés.';


--
-- Lot 05-C/1 (migration 139) : la boutique du retour et l'emplacement
-- où chaque ligne est rentrée.
--

ALTER TABLE ONLY public.retours
    ADD CONSTRAINT retours_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.stock_locations(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.retour_lignes
    ADD CONSTRAINT retour_lignes_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.stock_locations(id) ON DELETE RESTRICT;


--
-- Lot 05-C/2 (migration 140) : un emplacement « Défectueux » par boutique,
-- hors de la vente, des alertes et de la valeur vendable ; l'état de chaque
-- ligne de retour. Les corps de update_produits_stock_from_locations(),
-- sync_produits_stock_emplacement() et valeur_stock_au_cout() plus haut sont
-- ceux de la migration. Corps identiques à la migration (contrôle 28-E).
--

ALTER TABLE public.stock_locations DROP CONSTRAINT stock_locations_location_type_check;
ALTER TABLE public.stock_locations
  ADD CONSTRAINT stock_locations_location_type_check
  CHECK (location_type IN ('depot', 'magasin', 'defectueux'));

ALTER TABLE public.stock_locations ADD COLUMN boutique_id integer;

ALTER TABLE public.stock_locations
  ADD CONSTRAINT stock_locations_boutique_id_fkey FOREIGN KEY (boutique_id)
  REFERENCES public.stock_locations(id) ON DELETE CASCADE;

ALTER TABLE public.stock_locations
  ADD CONSTRAINT stock_locations_defectueux_boutique
  CHECK ((location_type = 'defectueux') = (boutique_id IS NOT NULL));

ALTER TABLE public.stock_locations
  ADD CONSTRAINT stock_locations_defectueux_non_principal
  CHECK (location_type <> 'defectueux' OR NOT COALESCE(est_principal, false));

CREATE UNIQUE INDEX ux_stock_locations_defectueux_boutique
  ON public.stock_locations USING btree (boutique_id) WHERE ((location_type)::text = 'defectueux'::text);

COMMENT ON COLUMN public.stock_locations.boutique_id IS
  'Lot 05-C/2 : la boutique d''un emplacement « Défectueux » (type defectueux) ; NULL pour une boutique ou un dépôt.';

ALTER TABLE public.retour_lignes ADD COLUMN etat character varying(12) DEFAULT 'revendable'::character varying NOT NULL;

ALTER TABLE public.retour_lignes
  ADD CONSTRAINT retour_lignes_etat_check CHECK (etat IN ('revendable', 'defectueux'));

COMMENT ON COLUMN public.retour_lignes.etat IS
  'Lot 05-C/2 : revendable = remis en rayon dans la boutique du retour ; defectueux = rangé dans son emplacement « Défectueux », hors de la vente.';

CREATE FUNCTION public.stock_vendable(p_produit_id integer) RETURNS integer
    LANGUAGE sql STABLE
    AS $$
  SELECT COALESCE(SUM(spl.quantite), 0)::integer
  FROM public.stock_par_location spl
  JOIN public.stock_locations sl ON sl.id = spl.location_id
  WHERE spl.produit_id = p_produit_id
    AND sl.actif
    AND sl.location_type <> 'defectueux'
$$;

COMMENT ON FUNCTION public.stock_vendable(integer) IS
  'Lot 05-C/2 : stock vendable d''un produit (emplacements actifs, hors « Défectueux ») — seule définition, tenue dans produits.stock par les triggers.';

CREATE FUNCTION public.valeur_stock_defectueux() RETURNS numeric
    LANGUAGE sql STABLE
    AS $$
  SELECT COALESCE(SUM(spl.valeur_stock), 0)::numeric(15,2)
  FROM public.stock_par_location spl
  JOIN public.stock_locations sl ON sl.id = spl.location_id AND sl.actif
  JOIN public.produits p ON p.id = spl.produit_id AND p.deleted_at IS NULL
  WHERE sl.location_type = 'defectueux'
$$;

COMMENT ON FUNCTION public.valeur_stock_defectueux() IS
  'Lot 05-C/2 : valeur au coût des articles rangés dans les emplacements « Défectueux » actifs (hors valeur vendable).';

CREATE FUNCTION public.sync_emplacement_defectueux() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_def  stock_locations%ROWTYPE;
  v_code varchar(20);
  v_nom  varchar(100);
BEGIN
  IF NEW.location_type = 'defectueux' THEN
    RETURN NEW;
  END IF;
  v_nom := left('Défectueux · ' || NEW.nom, 100);
  SELECT * INTO v_def FROM stock_locations
   WHERE boutique_id = NEW.id AND location_type = 'defectueux';

  IF v_def.id IS NULL THEN
    IF NEW.location_type = 'magasin' THEN
      v_code := left('DEF-' || NEW.code, 20);
      IF EXISTS (SELECT 1 FROM stock_locations WHERE code = v_code) THEN
        v_code := 'DEF-' || NEW.id;
      END IF;
      INSERT INTO stock_locations (code, nom, adresse, location_type, boutique_id, actif, est_principal)
      VALUES (v_code, v_nom, NEW.adresse, 'defectueux', NEW.id, COALESCE(NEW.actif, true), false);
    END IF;
    RETURN NEW;
  END IF;

  IF v_def.actif AND NOT COALESCE(NEW.actif, true)
     AND EXISTS (SELECT 1 FROM stock_par_location WHERE location_id = v_def.id AND quantite > 0) THEN
    RAISE EXCEPTION 'Le Défectueux de « % » contient encore des articles : sortez-les du stock avant de désactiver la boutique.', NEW.nom
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE stock_locations
     SET nom = v_nom,
         adresse = NEW.adresse,
         actif = COALESCE(NEW.actif, true)
   WHERE id = v_def.id
     AND (nom IS DISTINCT FROM v_nom
          OR adresse IS DISTINCT FROM NEW.adresse
          OR actif IS DISTINCT FROM COALESCE(NEW.actif, true));
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_sync_emplacement_defectueux AFTER INSERT OR UPDATE OF nom, adresse, actif, location_type ON public.stock_locations FOR EACH ROW EXECUTE FUNCTION public.sync_emplacement_defectueux();


--
-- Lot 16-A (migration 141) : données seulement — les factures fournisseur
-- créées automatiquement à la commande sont annulées et contre-passées ; une
-- base neuve n'en a pas.
--

--
-- Lot 16-B (migration 142) : six statuts de commande en sens unique, et qui
-- a annulé ou soldé, quand, pourquoi.
--

ALTER TABLE public.commandes_fournisseur DROP CONSTRAINT IF EXISTS commandes_fournisseur_statut_check;
ALTER TABLE public.commandes_fournisseur DROP CONSTRAINT IF EXISTS commandes_fournisseur_cloture_check;

ALTER TABLE public.commandes_fournisseur
  ADD COLUMN IF NOT EXISTS cloture_par integer,
  ADD COLUMN IF NOT EXISTS cloture_le timestamp without time zone,
  ADD COLUMN IF NOT EXISTS motif_cloture text;

COMMENT ON COLUMN public.commandes_fournisseur.cloture_par IS
  'Lot 16-B : utilisateur qui a annulé ou soldé la commande (sans clé étrangère, comme audit_log).';
COMMENT ON COLUMN public.commandes_fournisseur.motif_cloture IS
  'Lot 16-B : pourquoi la commande est annulée ou soldée (facultatif).';

ALTER TABLE public.commandes_fournisseur ALTER COLUMN statut SET DEFAULT 'brouillon';
ALTER TABLE public.commandes_fournisseur ALTER COLUMN statut SET NOT NULL;

ALTER TABLE public.commandes_fournisseur
  ADD CONSTRAINT commandes_fournisseur_statut_check CHECK (
    statut IN ('brouillon', 'envoyee', 'recue_partiel', 'recue', 'soldee', 'annulee')
  );

ALTER TABLE public.commandes_fournisseur
  ADD CONSTRAINT commandes_fournisseur_cloture_check CHECK (
    statut IN ('annulee', 'soldee')
    OR (cloture_par IS NULL AND cloture_le IS NULL AND motif_cloture IS NULL)
  );


--
-- Lot 17-A (migration 143) : une réception n'entre qu'une fois — clé de
-- saisie, et une réception appartient à une commande qui existe.
--

ALTER TABLE public.receptions
  ADD COLUMN IF NOT EXISTS cle_saisie varchar(80),
  ADD COLUMN IF NOT EXISTS empreinte_saisie varchar(64);

CREATE UNIQUE INDEX IF NOT EXISTS uq_receptions_cle_saisie ON public.receptions (cle_saisie) WHERE cle_saisie IS NOT NULL;

ALTER TABLE ONLY public.receptions
    ADD CONSTRAINT receptions_commande_id_fkey FOREIGN KEY (commande_id) REFERENCES public.commandes_fournisseur(id) ON DELETE RESTRICT;


--
-- Travail de nuit W3 (migration 147) : index mesurés par EXPLAIN — détail et
-- mesures dans 147_index_mesures.sql.
--

CREATE INDEX IF NOT EXISTS idx_ff_lignes_facture ON public.facture_fournisseur_lignes (facture_id);
CREATE INDEX IF NOT EXISTS idx_bl_devis ON public.bons_livraison (devis_id) WHERE devis_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bl_facture ON public.bons_livraison (facture_id) WHERE facture_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_devis_facture ON public.devis (facture_id) WHERE facture_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_avoir_retour ON public.factures_avoir (retour_id) WHERE retour_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mouvements_stock_reference ON public.mouvements_stock (reference_liee) WHERE reference_liee IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_factures_jour ON public.factures (((date_facture)::date)) WHERE deleted_at IS NULL;


--
-- PostgreSQL database dump complete
--

\unrestrict 32QMuwd3Eiz42CTsrmBHOioeAIafYgnOc7eepkuRQKXhQhqtisRdK3N4pk9IcAj

