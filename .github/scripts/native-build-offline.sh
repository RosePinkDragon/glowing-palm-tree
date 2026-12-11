#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

offline_home=$(mktemp -d)
trap 'rm -rf "$offline_home"' EXIT

# The GitHub-hosted runner has sudo. Run the check as the runner user in a
# separate network namespace, with an empty home and an explicit environment.
sudo unshare --net -- runuser -u "$(id -un)" -- env -i \
  PATH="$PATH" HOME="$offline_home" LC_ALL=C \
  EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1 \
  "$(command -v node)" .github/scripts/native-build.mjs "$@"
