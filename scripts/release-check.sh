#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/pi-tasks-release-check.XXXXXXXX")
trap 'rm -rf "$TMP_ROOT"' EXIT
NPM_CACHE="${TMP_ROOT}/npm-cache"
PACK_DIR="${TMP_ROOT}/pack"
CONSUMER_DIR="${TMP_ROOT}/consumer"
TRACKED_DIR="${TMP_ROOT}/tracked-checkout"

cd "${ROOT_DIR}"

mkdir -p "${NPM_CACHE}" "${PACK_DIR}" "${CONSUMER_DIR}"

echo "==> typecheck"
npm run typecheck

echo "==> check"
npm run check

echo "==> unit tests"
npm test

if [[ -z "${PI_SDK_ROOT:-}" ]]; then
	echo "PI_SDK_ROOT is required for native Pi SDK extension tests" >&2
	exit 1
fi

echo "==> native Pi SDK extension tests"
npm run test:native

echo "==> build"
# A clean output directory exposes obsolete files that an in-place tsc leaves behind.
npm run build -- --outDir "${TMP_ROOT}/generated"

echo "==> committed dist parity"
if ! git diff --no-index --stat -- "${TMP_ROOT}/generated" dist; then
	echo 'dist/ differs from a clean build; rebuild and remove obsolete outputs' >&2
	exit 1
fi
DIST_CHANGES="$(git diff --name-only -- dist)"
DIST_UNTRACKED="$(git ls-files --others --exclude-standard -- dist)"
if [[ -n "${DIST_CHANGES}" || -n "${DIST_UNTRACKED}" ]]; then
	git status --short --untracked-files=all -- dist >&2
	echo "dist/ does not match the generated build output; stage the rebuilt artifacts" >&2
	exit 1
fi

echo "==> source import smoke"
node --experimental-strip-types -e "import('./index.ts')"

echo "==> dist import smoke"
node -e "import('./dist/index.js')"

echo "==> tracked-checkout dist import smoke"
mkdir -p "${TRACKED_DIR}"
git checkout-index --all --prefix="${TRACKED_DIR}/"
(
	cd "${TRACKED_DIR}"
	node -e "import('./dist/index.js')"
)

echo "==> npm pack dry run"
env npm_config_cache="${NPM_CACHE}" npm pack --dry-run

echo "==> tarball install smoke"
env npm_config_cache="${NPM_CACHE}" npm pack --pack-destination "${PACK_DIR}"
TARBALL="$(find "${PACK_DIR}" -maxdepth 1 -name 'pi-tasks-*.tgz' -print -quit)"
if [[ -z "${TARBALL}" ]]; then
	echo "No package tarball was created" >&2
	exit 1
fi

(
	cd "${CONSUMER_DIR}"
	npm init -y >/dev/null
	env npm_config_cache="${NPM_CACHE}" npm install "${TARBALL}" >/dev/null
	node -e "import('pi-tasks')"
)

echo "==> audit"
env npm_config_cache="${NPM_CACHE}" npm audit --audit-level=low

echo "Release check passed"
