-- Lot 28-I : l'application n'est plus propriétaire de sa base.
--
-- Variables psql : base, app (rôle de connexion de l'API, mot de passe dans
-- backend/.env), proprio (propriétaire, sans connexion). À lancer connecté à
-- la base `base`, par l'utilisateur système de déploiement (socket), qui a
-- CREATEROLE. Rejouable : chaque instruction vérifie ou réaffirme l'état.
--
-- Résultat :
--   * `proprio` (NOLOGIN) possède la base, le schéma et chaque objet ; les
--     migrations tournent sous ce rôle (SET ROLE, variable DB_OWNER_ROLE) ;
--   * `app` lit et écrit les données (SELECT, INSERT, UPDATE, DELETE), utilise
--     les séquences, mais ne crée, ne modifie, ne vide ni ne supprime aucune
--     table, et ne retire aucun trigger ;
--   * journal d'audit : SELECT et INSERT seulement pour `app` (26-B) ;
--   * plus personne d'autre ne se connecte à la base (REVOKE … FROM PUBLIC).

\set ON_ERROR_STOP on

-- 0. Garde-fous, avant toute écriture. REASSIGN OWNED (étape 2) reprend aussi
--    les BASES possédées par `app`, toutes, pas seulement `base` : il ne doit
--    s'appliquer qu'à un rôle propre à ce client. Cas réel : une instance dont
--    l'API se connecte avec le compte de déploiement lui-même (hitek, `mohamed`
--    via le socket) — ce compte possède d'autres bases, et il resterait membre
--    du propriétaire, donc capable de tout. Il faut d'abord un rôle d'API dédié.
SELECT set_config('nolyx.app', :'app', false) AS role_garde,
       set_config('nolyx.base', :'base', false) AS base_garde,
       set_config('nolyx.proprio', :'proprio', false) AS proprio_garde;
DO $$
DECLARE
  v_app text := current_setting('nolyx.app');
  v_base text := current_setting('nolyx.base');
  v_autres text;
BEGIN
  IF v_app = current_user THEN
    RAISE EXCEPTION 'Le rôle de l''API (%) est celui qui lance ce script : il garderait tous les droits du propriétaire.', v_app
      USING HINT = 'Créer d''abord un rôle de connexion dédié à l''API, le mettre dans backend/.env, puis relancer avec --app <ce rôle>.';
  END IF;
  SELECT string_agg(quote_ident(datname), ', ' ORDER BY datname) INTO v_autres
  FROM pg_database
  WHERE datdba = (SELECT oid FROM pg_roles WHERE rolname = v_app) AND datname <> v_base;
  IF v_autres IS NOT NULL THEN
    RAISE EXCEPTION 'Le rôle de l''API (%) possède aussi : % ; REASSIGN OWNED les donnerait au propriétaire de %.', v_app, v_autres, v_base
      USING HINT = 'L''API doit avoir un rôle propre à ce client. Rien n''a été modifié.';
  END IF;
END $$;

-- 1. Le propriétaire existe, sans connexion, et l'utilisateur de déploiement
--    peut agir en son nom (SET ROLE) sans qu'aucun mot de passe soit stocké.
SELECT format('CREATE ROLE %I NOLOGIN', :'proprio')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'proprio') \gexec
-- 'USAGE' et non 'MEMBER' : depuis PostgreSQL 16, le créateur d'un rôle en est
-- membre (option ADMIN) sans en hériter les droits ; un GRANT de sa part ajoute
-- l'adhésion qui hérite (INHERIT et SET par défaut).
SELECT format('GRANT %I TO %I', :'proprio', current_user)
WHERE NOT pg_has_role(current_user, :'proprio', 'USAGE') \gexec
-- Reprendre les objets de `app` (client provisionné avant 28-I) demande d'avoir
-- aussi ses droits ; l'utilisateur de déploiement l'a créé, il peut se l'accorder.
SELECT format('GRANT %I TO %I', :'app', current_user)
WHERE NOT pg_has_role(current_user, :'app', 'USAGE') \gexec

-- 2. La base et le schéma d'abord (REASSIGN exige que le nouveau propriétaire
--    puisse créer dans le schéma de chaque objet), puis tout ce que possède
--    `app`. Rien à reprendre sur un client neuf : `app` n'a jamais rien créé.
SELECT format('ALTER DATABASE %I OWNER TO %I', :'base', :'proprio') \gexec
SELECT format('ALTER SCHEMA public OWNER TO %I', :'proprio') \gexec
SELECT format('REASSIGN OWNED BY %I TO %I', :'app', :'proprio') \gexec

-- Plus rien ne doit appartenir à un autre rôle : les droits de l'étape 4 se
-- donnent au nom du propriétaire et ne couvriraient pas ces objets. Cas réel :
-- une base bâtie par le compte de déploiement (hitek) — à restaurer sous le
-- propriétaire plutôt qu'à reprendre (deploy/README.md).
DO $$
DECLARE
  v_proprio text := current_setting('nolyx.proprio');
  n int;
  autres text;
BEGIN
  SELECT count(*), string_agg(DISTINCT pg_get_userbyid(c.relowner), ', ') INTO n, autres
  FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
  WHERE ns.nspname = 'public' AND c.relowner <> (SELECT oid FROM pg_roles WHERE rolname = v_proprio);
  IF n > 0 THEN
    RAISE EXCEPTION '28-I : % objet(s) n''appartiennent pas à % (propriétaire(s) : %)', n, v_proprio, autres
      USING HINT = 'Restaurer la base sous le propriétaire (deploy/README.md, instance hitek) ; aucun droit n''a été changé.';
  END IF;
END $$;

-- Les droits se donnent au nom du propriétaire (sinon « no privileges were
-- revoked » sur ce qui ne relève que de lui).
SELECT format('SET ROLE %I', :'proprio') \gexec

-- 3. Connexion : `app` seulement (et le propriétaire).
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'base') \gexec
SELECT format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO %I', :'base', :'app') \gexec
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SELECT format('REVOKE CREATE ON SCHEMA public FROM %I', :'app') \gexec
SELECT format('GRANT USAGE ON SCHEMA public TO %I', :'app') \gexec

-- 4. Données : lecture et écriture, jamais TRUNCATE, REFERENCES ni TRIGGER.
SELECT format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', :'app') \gexec
SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I', :'app') \gexec
SELECT format('GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO %I', :'app') \gexec
-- Fonctions : exécutables par tous par défaut (droit EXECUTE à PUBLIC), rien à donner.

-- 5. Journal d'audit : ajout seul, aussi par les droits (26-B le garde par trigger).
SELECT format('REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_log FROM %I', :'app') \gexec
REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_log FROM PUBLIC;

-- 6. Ce que les migrations futures créeront sous `proprio` est ouvert à `app`
--    de la même façon. Une nouvelle table que `app` doit seulement lire, ou
--    remplir sans modifier, le dit dans sa migration (REVOKE explicite).
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', :'proprio', :'app') \gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO %I', :'proprio', :'app') \gexec

RESET ROLE;

-- 7. Contrôle (lecture du catalogue seulement, rien n'est essayé sur les
--    données) : une erreur ici fait sortir psql en échec.
SELECT set_config('nolyx.app', :'app', false) AS role_controle,
       set_config('nolyx.proprio', :'proprio', false) AS proprio_controle;
DO $$
DECLARE
  app text := current_setting('nolyx.app');
  proprio text := current_setting('nolyx.proprio');
  n int;
  autres text;
BEGIN
  -- Tout appartient au propriétaire, pas seulement « plus rien à l'API » : un
  -- objet d'un troisième rôle (compte de déploiement, ancien propriétaire)
  -- échappe aux GRANT de l'étape 4, donnés au nom du propriétaire.
  SELECT count(*), string_agg(DISTINCT pg_get_userbyid(c.relowner), ', ') INTO n, autres
  FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
  WHERE ns.nspname = 'public' AND c.relowner <> (SELECT oid FROM pg_roles WHERE rolname = proprio);
  IF n > 0 THEN
    RAISE EXCEPTION '28-I : % objet(s) n''appartiennent pas à % (propriétaire(s) : %)', n, proprio, autres
      USING HINT = 'Base dont un autre rôle que l''API possède des objets : la restaurer sous le propriétaire (deploy/README.md, instance hitek).';
  END IF;
  IF has_schema_privilege(app, 'public', 'CREATE') THEN
    RAISE EXCEPTION '28-I : % peut encore créer dans le schéma public', app;
  END IF;
  IF has_table_privilege(app, 'public.audit_log', 'UPDATE')
     OR has_table_privilege(app, 'public.audit_log', 'DELETE')
     OR has_table_privilege(app, 'public.audit_log', 'TRUNCATE') THEN
    RAISE EXCEPTION '28-I : % peut encore modifier ou effacer le journal', app;
  END IF;
  -- Par l'oid : un nom passé à has_table_privilege est résolu avant le filtre
  -- de schéma (« relation public.pg_statistic does not exist »).
  SELECT count(*) INTO n FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
  WHERE ns.nspname = 'public' AND c.relkind IN ('r', 'p')
    AND NOT (has_table_privilege(app, c.oid, 'SELECT') AND has_table_privilege(app, c.oid, 'INSERT'));
  IF n > 0 THEN
    RAISE EXCEPTION '28-I : % table(s) que % ne peut ni lire ni remplir', n, app;
  END IF;
  SELECT count(*) INTO n FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
  WHERE ns.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname <> 'audit_log'
    AND NOT (has_table_privilege(app, c.oid, 'UPDATE') AND has_table_privilege(app, c.oid, 'DELETE'));
  IF n > 0 THEN
    RAISE EXCEPTION '28-I : % table(s) que % ne peut pas modifier', n, app;
  END IF;
  SELECT count(*) INTO n FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
  WHERE ns.nspname = 'public' AND c.relkind IN ('r', 'p') AND has_table_privilege(app, c.oid, 'TRUNCATE');
  IF n > 0 THEN
    RAISE EXCEPTION '28-I : % peut vider % table(s)', app, n;
  END IF;
  SELECT count(*) INTO n FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
  WHERE ns.nspname = 'public'
    AND CASE WHEN c.relkind = 'S' THEN NOT has_sequence_privilege(app, c.oid, 'USAGE') ELSE false END;
  IF n > 0 THEN
    RAISE EXCEPTION '28-I : % séquence(s) inutilisables par %', n, app;
  END IF;
  RAISE NOTICE '28-I : droits de % vérifiés (propriétaire séparé, journal en ajout seul)', app;
END;
$$;
