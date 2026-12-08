-- 142 · Lot 16-B : des statuts de commande qui ne reviennent pas en arrière.
--
-- Avant : en_attente, validee, expediee, livree, annulee, sans garde — une
-- commande reçue passait « annulée » puis « en attente », donc modifiable ;
-- une commande reçue en partie restait « validée », sans reste à recevoir.
-- Six états désormais (le service les tient en sens unique) :
--   brouillon      se prépare, se modifie, se supprime ;
--   envoyee        partie chez le fournisseur, attend la marchandise ;
--   recue_partiel  une partie est arrivée (posé par une réception) ;
--   recue          tout est arrivé (posé par une réception) ;
--   soldee         reçue en partie, le reste ne viendra pas (« Solder le reste ») ;
--   annulee        rien n'est arrivé et rien ne viendra.
-- « Expédiée » disparaît (question 3 de la fiche 16 prise comme proposée) :
-- la date de livraison prévue dit quand la marchandise arrive.
--
-- Reprise, d'après ce qui a réellement été reçu :
--   en_attente          → brouillon (envoyee, recue_partiel ou recue s'il a
--                         déjà reçu : l'API le permettait) ;
--   validee, expediee   → envoyee, recue_partiel ou recue ;
--   livree              → recue, ou soldee si un reste n'est jamais arrivé
--                         (une réception partielle fermait la commande avant
--                         la réparation d'octobre) ;
--   annulee             → annulee si rien n'est arrivé ; recue si tout est
--                         arrivé ; soldee si une partie seulement (la
--                         marchandise est entrée : la commande n'est pas
--                         « annulée »).
-- Annuler et solder notent qui, quand et pourquoi (cloture_par, cloture_le,
-- motif_cloture) ; la reprise ne connaît ni l'auteur ni la date et écrit son
-- motif. Une ligne d'audit « systeme » pour chaque commande dont le sens
-- change (livrée devenue soldée, annulée devenue reçue ou soldée).

ALTER TABLE commandes_fournisseur DROP CONSTRAINT IF EXISTS commandes_fournisseur_statut_check;
ALTER TABLE commandes_fournisseur DROP CONSTRAINT IF EXISTS commandes_fournisseur_cloture_check;

ALTER TABLE commandes_fournisseur
  ADD COLUMN IF NOT EXISTS cloture_par integer,
  ADD COLUMN IF NOT EXISTS cloture_le timestamp without time zone,
  ADD COLUMN IF NOT EXISTS motif_cloture text;

COMMENT ON COLUMN commandes_fournisseur.cloture_par IS
  'Lot 16-B : utilisateur qui a annulé ou soldé la commande (sans clé étrangère, comme audit_log).';
COMMENT ON COLUMN commandes_fournisseur.motif_cloture IS
  'Lot 16-B : pourquoi la commande est annulée ou soldée (facultatif).';

DO $$
DECLARE
  r RECORD;
  v_nouveau varchar(20);
  v_comptes jsonb := '{}'::jsonb;
  v_soldees text;
BEGIN
  FOR r IN
    SELECT c.id, c.numero_commande, c.statut, c.sous_total,
           COALESCE(q.recue, 0) AS recue, COALESCE(q.reste, 0) AS reste
      FROM commandes_fournisseur c
      LEFT JOIN LATERAL (
        SELECT SUM(LEAST(o.qte, COALESCE(x.qte, 0))) AS recue,
               SUM(GREATEST(o.qte - COALESCE(x.qte, 0), 0)) AS reste
          FROM (SELECT produit_id, SUM(quantite) AS qte
                  FROM commande_lignes WHERE commande_id = c.id GROUP BY produit_id) o
          LEFT JOIN (SELECT rl.produit_id, SUM(rl.quantite_recue) AS qte
                       FROM reception_lignes rl JOIN receptions rr ON rr.id = rl.reception_id
                      WHERE rr.commande_id = c.id GROUP BY rl.produit_id) x
            ON x.produit_id = o.produit_id
      ) q ON true
     WHERE c.statut IS NULL
        OR c.statut NOT IN ('brouillon', 'envoyee', 'recue_partiel', 'recue', 'soldee')
        OR (c.statut = 'annulee' AND COALESCE(q.recue, 0) > 0)
     ORDER BY c.id
       FOR UPDATE OF c
  LOOP
    v_nouveau := CASE
      WHEN r.statut = 'annulee' THEN CASE WHEN r.recue = 0 THEN 'annulee'
                                          WHEN r.reste = 0 THEN 'recue'
                                          ELSE 'soldee' END
      WHEN r.statut = 'livree' THEN CASE WHEN r.reste = 0 THEN 'recue' ELSE 'soldee' END
      WHEN r.recue = 0 THEN CASE WHEN COALESCE(r.statut, 'en_attente') = 'en_attente' THEN 'brouillon' ELSE 'envoyee' END
      WHEN r.reste = 0 THEN 'recue'
      ELSE 'recue_partiel'
    END;

    UPDATE commandes_fournisseur
       SET statut = v_nouveau,
           motif_cloture = CASE
             WHEN v_nouveau = 'soldee' AND r.statut = 'livree'
               THEN 'Reprise 142 : marquée livrée alors qu''un reste n''est jamais arrivé'
             WHEN v_nouveau = 'soldee' AND r.statut = 'annulee'
               THEN 'Reprise 142 : annulée après une réception partielle'
             ELSE motif_cloture END
     WHERE id = r.id;

    IF v_nouveau = 'soldee' OR (r.statut = 'annulee' AND v_nouveau = 'recue') THEN
      INSERT INTO audit_log
        (user_id, action, table_name, record_id, old_values, new_values,
         document_numero, montant, motif, source)
      VALUES
        (NULL, 'update_statut', 'commandes_fournisseur', r.id,
         jsonb_build_object('statut', r.statut),
         jsonb_build_object('statut', v_nouveau, 'recu', r.recue, 'reste_non_recu', r.reste),
         r.numero_commande, r.sous_total,
         CASE WHEN r.statut = 'livree'
              THEN 'Marquée livrée alors qu''un reste n''est jamais arrivé : soldée (lot 16-B)'
              WHEN v_nouveau = 'recue'
              THEN 'Annulée après avoir été reçue en entier : la marchandise est entrée, la commande est reçue (lot 16-B)'
              ELSE 'Annulée après une réception partielle : la marchandise reçue est entrée, la commande est soldée (lot 16-B)' END,
         'systeme');
    END IF;

    v_comptes := jsonb_set(v_comptes, ARRAY[COALESCE(r.statut, 'null') || ' → ' || v_nouveau],
                           to_jsonb(COALESCE((v_comptes ->> (COALESCE(r.statut, 'null') || ' → ' || v_nouveau))::int, 0) + 1));
  END LOOP;

  RAISE NOTICE '142 : statuts de commande repris : %', v_comptes;

  SELECT string_agg(numero_commande, ', ' ORDER BY id) INTO v_soldees
    FROM commandes_fournisseur
   WHERE statut = 'soldee' AND motif_cloture LIKE 'Reprise 142%';
  IF v_soldees IS NOT NULL THEN
    RAISE NOTICE '142 : commandes soldées par la reprise (un reste n''est jamais arrivé) : %', v_soldees;
  END IF;
END $$;

ALTER TABLE commandes_fournisseur ALTER COLUMN statut SET DEFAULT 'brouillon';
ALTER TABLE commandes_fournisseur ALTER COLUMN statut SET NOT NULL;

ALTER TABLE commandes_fournisseur
  ADD CONSTRAINT commandes_fournisseur_statut_check CHECK (
    statut IN ('brouillon', 'envoyee', 'recue_partiel', 'recue', 'soldee', 'annulee')
  );

-- Seules une commande annulée ou soldée portent une clôture.
ALTER TABLE commandes_fournisseur
  ADD CONSTRAINT commandes_fournisseur_cloture_check CHECK (
    statut IN ('annulee', 'soldee')
    OR (cloture_par IS NULL AND cloture_le IS NULL AND motif_cloture IS NULL)
  );
