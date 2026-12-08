# Lot 28-I — à sourcer (`. deploy/lib-proprio.sh`), pas à lancer.
#
# L'API se connecte avec le rôle de backend/.env (<slug>_user), qui ne crée,
# ne vide ni ne supprime aucune table. Migrations, vidage de la démo et
# restauration tournent sous le propriétaire <slug>_owner (sans connexion) :
# l'utilisateur système de déploiement s'y connecte par le socket, sans mot de
# passe, et agit en son nom (SET ROLE, variable DB_OWNER_ROLE lue par
# migrate.mjs, ci-db-setup.mjs et seed-hitek-demo.mjs).

# Le client a-t-il un propriétaire séparé ? (non : provisionné avant 28-I et
# pas encore repris par deploy/droits-base.sh)
proprio_existe() {
  psql -d postgres -tAc "SELECT 1 FROM pg_roles WHERE rolname = '${1}_owner'" | grep -q 1
}

# Préfixe d'environnement pour une commande node du backend, à placer devant
# elle avec `env` : `env $(env_proprio acme) node migrate.mjs`. Vide si le
# client n'a pas de propriétaire séparé (la commande garde le rôle de .env).
env_proprio() {
  if proprio_existe "$1"; then
    echo "DB_HOST=${PGSOCKET:-/var/run/postgresql} DB_USER=$(whoami) DB_PASSWORD= DB_OWNER_ROLE=${1}_owner"
  fi
}

# Message pour un client pas encore repris.
avertir_sans_proprio() {
  echo "ATTENTION: « $1 » n'a pas de propriétaire séparé : l'API possède encore sa base"
  echo "           (elle pourrait vider le journal ou supprimer une table)."
  echo "           Une fois, après une sauvegarde : bash deploy/droits-base.sh $1   (lot 28-I)"
}
