-- Lot 13-C : une seule affectation, un seul écran.
--
-- Avant : deux tables disaient où travaille un employé. L'écran « Affectations »
-- écrivait `utilisateur_locations`, la fiche utilisateur `user_location_roles`,
-- et la caisse lisait l'union : un vendeur « passé » de MAG-1 à MAG-2 par
-- Affectations gardait MAG-1. La boutique par défaut n'était lue par personne.
-- Après : `user_location_roles` seule, `role_at_location` retirée (toujours
-- « both »), une boutique par défaut au plus par utilisateur.
--
-- La reprise est une union : un couple (utilisateur, emplacement) présent dans
-- l'une ou l'autre table est gardé. Elle peut donc élargir des droits — la
-- requête de deploy/README.md (« Mise à jour vers la 128 ») les liste avant la
-- mise à jour.

DO $$
DECLARE
  n integer;
BEGIN
  IF to_regclass('public.utilisateur_locations') IS NOT NULL THEN
    -- 1. Union : chaque affectation de l'écran « Affectations » rejoint la fiche.
    INSERT INTO public.user_location_roles (utilisateur_id, location_id, role_at_location, est_defaut)
    SELECT ul.utilisateur_id, ul.location_id, 'both', false
      FROM public.utilisateur_locations ul
    ON CONFLICT (utilisateur_id, location_id) DO NOTHING;
    GET DIAGNOSTICS n = ROW_COUNT;
    RAISE NOTICE 'Lot 13-C : % affectation(s) reprise(s) de l''écran Affectations', n;

    -- 2. Le défaut de cet écran ne vaut que pour un utilisateur qui n'en a pas.
    UPDATE public.user_location_roles r
       SET est_defaut = true
      FROM public.utilisateur_locations ul
     WHERE ul.est_defaut
       AND ul.utilisateur_id = r.utilisateur_id
       AND ul.location_id = r.location_id
       AND NOT EXISTS (
         SELECT 1 FROM public.user_location_roles d
          WHERE d.utilisateur_id = r.utilisateur_id AND d.est_defaut
       );

    DROP TABLE public.utilisateur_locations;
  END IF;
END $$;

-- 3. Une boutique par défaut au plus : la plus ancienne affectation l'emporte.
UPDATE public.user_location_roles r
   SET est_defaut = false
 WHERE r.est_defaut
   AND EXISTS (
     SELECT 1 FROM public.user_location_roles o
      WHERE o.utilisateur_id = r.utilisateur_id AND o.est_defaut AND o.id < r.id
   );

-- 4. Un employé affecté a toujours sa boutique par défaut (comme à la création
--    par la fiche utilisateur) : sa plus ancienne affectation.
UPDATE public.user_location_roles r
   SET est_defaut = true
 WHERE r.id IN (
   SELECT min(x.id) FROM public.user_location_roles x
    GROUP BY x.utilisateur_id
   HAVING NOT bool_or(x.est_defaut)
 );

CREATE UNIQUE INDEX IF NOT EXISTS ux_user_location_roles_defaut
  ON public.user_location_roles USING btree (utilisateur_id) WHERE est_defaut;

-- 5. Le rôle par emplacement ne servait à rien (toujours « both ») : l'accès se
--    lit dans l'affectation, le métier dans le rôle du compte. La fonction SQL
--    qui le lisait n'a aucun appelant.
DROP FUNCTION IF EXISTS public.get_user_location_role(integer, integer);
ALTER TABLE public.user_location_roles DROP COLUMN IF EXISTS role_at_location;

COMMENT ON TABLE public.user_location_roles IS
  'Affectations utilisateur ↔ emplacement (lot 13-C : seule table). est_defaut = emplacement par défaut, un au plus par utilisateur.';
