-- 114 — Marque « base de démonstration » (lot 28-G1).
--
-- seed-hitek-demo.mjs (lancé chaque nuit par deploy/reset-demo.sh) vide les
-- tables métier de la base désignée par DB_NAME / .env. Lancé dans le dossier
-- d'un client, il effaçait ses données : il ne vérifiait rien. Il refuse
-- désormais toute base dont company_settings.mode_demo n'est pas vrai.
--
-- Faux par défaut : aucune base existante ne devient effaçable par cette
-- migration. Seul `provision-client.sh --demo` (via ci-db-setup.mjs,
-- MODE_DEMO=true) pose la marque ; une démo déjà installée se marque une fois
-- à la main (deploy/README.md, « Instance de démonstration »). L'API ne
-- l'écrit jamais (CompanySettingsService met à jour une liste fixe de colonnes).
--
-- Base neuve : ci-baseline.sql porte la colonne (une base neuve ne joue pas
-- les migrations, elle les marque faites).

ALTER TABLE company_settings
  ADD COLUMN IF NOT EXISTS mode_demo BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN company_settings.mode_demo IS
  'Base de démonstration : seule une base marquée peut être vidée par seed-hitek-demo.mjs (lot 28-G1).';
