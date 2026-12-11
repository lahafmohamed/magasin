#!/usr/bin/env bash
# Teste la restauration du dernier dump d'un client dans une base jetable.
# Une sauvegarde non testée n'est pas une sauvegarde.
#
# Usage :
#   bash deploy/test-restore.sh <slug> [fichier.dump]
#
# Restaure ~/backups/<slug>/<dernier>.dump (ou le fichier donné, par exemple
# une copie hors serveur sortie par recuperer-sauvegarde.sh) dans restore_test_<slug>,
# vérifie quelques comptages de tables clés, puis supprime la base jetable.
# À lancer chaque semaine (cron) ou avant toute opération risquée :
#   0 5 * * 1 /chemin/deploy/test-restore.sh hitek >> ~/backups/restore-test.log 2>&1
set -euo pipefail

SLUG="${1:-}"
if [ -z "$SLUG" ]; then echo "Usage: $0 <slug> [fichier.dump]"; exit 1; fi

BACKUP_DIR="$HOME/backups/$SLUG"
TEST_DB="restore_test_${SLUG//-/_}"

# Fichier donné (copie hors serveur récupérée par recuperer-sauvegarde.sh),
# sinon le dernier dump local.
LATEST="${2:-$(ls -1t "$BACKUP_DIR"/*.dump 2>/dev/null | head -1 || true)}"
if [ -z "$LATEST" ] || [ ! -f "$LATEST" ]; then echo "ERREUR: aucun dump (${LATEST:-$BACKUP_DIR})"; exit 1; fi

echo "=== Test de restauration '$SLUG' — $(basename "$LATEST") ==="

# Base jetable (droits du user système via socket)
dropdb --if-exists "$TEST_DB"
createdb "$TEST_DB"
trap 'dropdb --if-exists "$TEST_DB"' EXIT

# --no-owner/--no-acl : le dump appartient au user du client, on restaure en local
pg_restore --no-owner --no-acl -d "$TEST_DB" "$LATEST"

echo "--- Vérifications ---"
psql -d "$TEST_DB" -v ON_ERROR_STOP=1 -tA <<'SQL'
SELECT 'utilisateurs          : ' || COUNT(*) FROM utilisateurs;
SELECT 'tiers                 : ' || COUNT(*) FROM tiers;
SELECT 'produits              : ' || COUNT(*) FROM produits;
SELECT 'factures              : ' || COUNT(*) FROM factures;
SELECT 'ecritures_comptables  : ' || COUNT(*) FROM ecritures_comptables;
SELECT 'migrations appliquées : ' || COUNT(*) FROM schema_migrations;
SQL

# Lot 28-B : contrôles chiffrés (grand livre équilibré, stock, valeur du stock,
# payé des factures). Un contrôle en échec fait sortir en code 1 (avant : une
# simple ligne « ATTENTION » et le code 0).
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND="$SCRIPT_DIR/../backend"
if ! (cd "$BACKEND" && DB_HOST="${PGHOST:-/var/run/postgresql}" DB_USER="${PGUSER:-$(whoami)}" DB_PASSWORD="${PGPASSWORD:-}" DB_NAME="$TEST_DB" \
      node scripts/verifier-base.mjs); then
  echo "=== ÉCHEC : la sauvegarde se restaure, mais ses chiffres ne tiennent pas ==="
  exit 1
fi

echo "=== Restauration OK — base jetable supprimée ==="
