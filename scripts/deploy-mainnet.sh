#!/usr/bin/env bash
# Mainnet deploy with icp-cli.
#   scripts/deploy-mainnet.sh backend|frontend [--build-only]
# --build-only builds and changes nothing live.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
target="${1:-}"; mode="${2:-}"
[[ "$target" =~ ^(backend|frontend)$ && ( -z "$mode" || "$mode" == --build-only ) ]] || { echo "usage: $0 backend|frontend [--build-only]" >&2; exit 2; }

set -a
# shellcheck disable=SC1090
source "${SKIPPY_ENV_FILE:-.env}"
# .env holds whatever network dfx last touched, so pin the mainnet values the frontend build reads.
DFX_NETWORK=ic
CANISTER_ID_SKIPPY_MMUCC_BACKEND=7v2xi-bqaaa-aaaan-q6lpa-cai
CANISTER_ID_SKIPPY_MMUCC_FRONTEND=qz5xy-maaaa-aaaah-avxfa-cai
CANISTER_ID_INTERNET_IDENTITY=rdmx6-jaaaa-aaaaa-aaadq-cai
set +a
: "${VITE_PROXY_URL:?must be set in .env}"

name="skippy_mmucc_${target}"
if [[ "$mode" == --build-only ]]; then exec icp build "$name"; fi

identity="${SKIPPY_ICP_IDENTITY:-skippy-deployer}"
if [[ "$target" == backend ]]; then
  : "${COMMANDER_PRINCIPAL:?must be set in .env}" "${PARTNER_PRINCIPAL:?must be set in .env}"
  # --mode upgrade: post_upgrade must re-apply the whitelist even when the wasm is unchanged.
  # It can never reinstall, which would wipe stored data.
  exec icp deploy "$name" -e ic --identity "$identity" --no-create --mode upgrade \
    --args "(principal \"${COMMANDER_PRINCIPAL}\", principal \"${PARTNER_PRINCIPAL}\", principal \"${CANISTER_ID_SKIPPY_MMUCC_FRONTEND}\")"
fi
exec icp deploy "$name" -e ic --identity "$identity" --no-create --mode upgrade
