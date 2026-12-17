#!/bin/sh
set -eu

umask 077
mkdir -p .secrets

if [ ! -f .env ]; then
  cat > .env <<EOF
KEYCLOAK_ADMIN_USERNAME=flowops-admin
KEYCLOAK_ADMIN_PASSWORD=$(openssl rand -hex 32)
FLOWOPS_EMPLOYEE_USERNAME=flowops-employee
FLOWOPS_EMPLOYEE_PASSWORD=$(openssl rand -hex 32)
FLOWOPS_APPROVER_USERNAME=flowops-approver
FLOWOPS_APPROVER_PASSWORD=$(openssl rand -hex 32)
FLOWOPS_ADMIN_USERNAME=flowops-operator
FLOWOPS_ADMIN_PASSWORD=$(openssl rand -hex 32)
GRAFANA_ADMIN_PASSWORD=$(openssl rand -hex 32)
EOF
fi

if ! grep -q '^GRAFANA_ADMIN_PASSWORD=' .env; then
  printf 'GRAFANA_ADMIN_PASSWORD=%s\n' "$(openssl rand -hex 32)" >> .env
fi

if [ ! -f .secrets/metrics-token ]; then
  openssl rand -hex 32 > .secrets/metrics-token
fi

chmod 600 .env .secrets/metrics-token
printf 'Created protected local credentials in ignored .env and .secrets files.\n'
