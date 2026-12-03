#!/usr/bin/env bash
# Local build validation only. This script never deploys or makes Cloudflare API requests.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
if [[ -n ${TP_QUAL_PREFIX:-} ]]; then
  projects=('broker:poc-isolated-qual' 'compute:poc-isolated-qual' 'listener-ca:poc-isolated-qual' '.:poc-isolated-qual')
else
  projects=('broker:poc-scale-qual' 'compute:poc-scale-qual' 'listener-ca:poc-scale-qual-sso' 'saml-helper:poc-scale-qual-sso' '.:poc-scale-qual-sso')
fi
for item in "${projects[@]}"; do
  project=${item%%:*}
  mode=${item#*:}
  printf '\nChecking %s (%s)\n' "$project" "$mode"
  (cd "$root/$project" && "$root/node_modules/.bin/cf" deploy --mode "$mode" --dry-run)
done
printf '\nMigration files and hashes (apply in lexical order):\n'
(cd "$root" && shasum -a 256 migrations/*.sql)
