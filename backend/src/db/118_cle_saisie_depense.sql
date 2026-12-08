-- 118 — Une dépense ne bouge l'argent qu'une fois (lot 09-A).
--
-- Un double clic, un renvoi après coupure ou deux écrans ouverts créaient
-- deux dépenses et deux sorties de tiroir. Le formulaire crée une clé à son
-- ouverture et la garde après une erreur réseau ; même clé et même contenu :
-- la dépense existante est rendue ; même clé, autre contenu : 409.
-- Base neuve : colonnes et index aussi dans ci-baseline.sql.

ALTER TABLE depenses
  ADD COLUMN IF NOT EXISTS cle_saisie varchar(80),
  ADD COLUMN IF NOT EXISTS empreinte_saisie varchar(64);

CREATE UNIQUE INDEX IF NOT EXISTS uq_depenses_cle_saisie ON depenses (cle_saisie) WHERE cle_saisie IS NOT NULL;
