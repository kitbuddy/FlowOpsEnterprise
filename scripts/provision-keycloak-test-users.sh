#!/bin/sh
set -eu

if [ ! -f .env ] || [ ! -f .secrets/metrics-token ]; then
  printf 'Run scripts/init-local-development.sh first.\n' >&2
  exit 1
fi

set -a
. ./.env
set +a

: "${KEYCLOAK_ADMIN_USERNAME:?Missing Keycloak bootstrap username}"
: "${KEYCLOAK_ADMIN_PASSWORD:?Missing Keycloak bootstrap password}"
: "${FLOWOPS_EMPLOYEE_USERNAME:?Missing employee username}"
: "${FLOWOPS_EMPLOYEE_PASSWORD:?Missing employee password}"
: "${FLOWOPS_APPROVER_USERNAME:?Missing approver username}"
: "${FLOWOPS_APPROVER_PASSWORD:?Missing approver password}"
: "${FLOWOPS_ADMIN_USERNAME:?Missing admin username}"
: "${FLOWOPS_ADMIN_PASSWORD:?Missing admin password}"

config=/tmp/flowops-kcadm.config
kc() {
  docker compose exec -T keycloak /opt/keycloak/bin/kcadm.sh "$@" --config "$config"
}

docker compose exec -T keycloak /opt/keycloak/bin/kcadm.sh config credentials \
  --server http://localhost:8080 \
  --realm master \
  --user "$KEYCLOAK_ADMIN_USERNAME" \
  --password "$KEYCLOAK_ADMIN_PASSWORD" \
  --config "$config" >/dev/null

for role in EMPLOYEE APPROVER ADMIN; do
  if ! kc get "roles/$role" -r flowops >/dev/null 2>&1; then
    kc create roles -r flowops -s "name=$role" >/dev/null
  fi
done

create_or_update_user() {
  username=$1
  password=$2
  role=$3
  user_id=$(kc get users -r flowops -q "username=$username" |
    python3 -c 'import json,sys; users=json.load(sys.stdin); print(users[0]["id"] if users else "")')
  if [ -z "$user_id" ]; then
    kc create users -r flowops -s "username=$username" -s enabled=true >/dev/null
    user_id=$(kc get users -r flowops -q "username=$username" |
      python3 -c 'import json,sys; users=json.load(sys.stdin); print(users[0]["id"] if users else "")')
  fi
  if [ -z "$user_id" ]; then
    printf 'Could not provision a Keycloak test identity.\n' >&2
    exit 1
  fi
  kc update "users/$user_id" -r flowops \
    -s firstName=FlowOps \
    -s "lastName=$role" \
    -s "email=$role@flowops.invalid" \
    -s emailVerified=true
  kc set-password -r flowops --username "$username" --new-password "$password" >/dev/null
  kc add-roles -r flowops --uusername "$username" --rolename "$role"
}

create_or_update_user "$FLOWOPS_EMPLOYEE_USERNAME" "$FLOWOPS_EMPLOYEE_PASSWORD" EMPLOYEE
create_or_update_user "$FLOWOPS_APPROVER_USERNAME" "$FLOWOPS_APPROVER_PASSWORD" APPROVER
create_or_update_user "$FLOWOPS_ADMIN_USERNAME" "$FLOWOPS_ADMIN_PASSWORD" ADMIN

developer_id=$(kc get users -r flowops -q username=developer |
  python3 -c 'import json,sys; users=json.load(sys.stdin); print(users[0]["id"] if users else "")')
if [ -n "$developer_id" ]; then
  kc update "users/$developer_id" -r flowops -s enabled=false
fi

printf 'Provisioned local EMPLOYEE, APPROVER, and ADMIN identities; credential values were not printed.\n'
