#!/bin/sh
# Pehli baar secret aur admin password banata hai (git me nahi jata)
cd "$(dirname "$0")"
if [ ! -f .env ]; then
  (umask 077; printf "APP_SECRET=%s\nADMIN_PASSWORD=%s\n" "$(openssl rand -hex 32)" "$(openssl rand -hex 8)" > .env)
fi
set -a; . ./.env; set +a
echo "Login: admin / $ADMIN_PASSWORD"
exec node server.js
