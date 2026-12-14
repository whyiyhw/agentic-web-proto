#!/usr/bin/env bash
# Deploy the static site to Cloudflare (Workers static assets, the current form of Pages)
# as Worker "opc-fleet" on the custom domain fleet.whyiyhw.com. wrangler creates the DNS
# record and certificate for the custom domain itself.
#
# Only what the browser needs is uploaded: the bundle and its config are built in a temp dir
# outside the repo, so proxy/, scripts/, tests/, the top-level README and git files can never
# be published. runtime/README.md (the Apache-2.0 change notes) ships with the runtime.
# Usage: scripts/deploy-pages.sh [--dry-run]
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d -t opc-fleet-site)"
trap 'rm -rf "$work"' EXIT
node "$root/scripts/contract-check.mjs" "$root" >/dev/null || { echo "contract-check failed; not deploying" >&2; exit 1; }
mkdir -p "$work/public"
rsync -a --exclude '.git*' --exclude '.DS_Store' --exclude '.wrangler' --exclude 'node_modules' \
  --exclude '.assetsignore' --exclude 'wrangler.*' --exclude 'proxy/' --exclude 'scripts/' \
  --exclude '/README.md' --exclude 'tests/' "$root/" "$work/public/"
cat > "$work/wrangler.jsonc" <<'JSON'
{
  "name": "opc-fleet",
  "compatibility_date": "2026-12-01",
  "assets": { "directory": "./public" },
  "workers_dev": false,
  "routes": [{ "pattern": "fleet.whyiyhw.com", "custom_domain": true }]
}
JSON
echo "bundle: $(find "$work/public" -type f | wc -l | tr -d ' ') files"
cd "$work"
if [ "${1:-}" = "--dry-run" ]; then
  find public -type f | sed 's#^public/##' | sort
  npx wrangler deploy --dry-run
  exit 0
fi
npx wrangler deploy
