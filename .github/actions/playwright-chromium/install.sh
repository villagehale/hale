#!/usr/bin/env bash
# Browsers were restored, or the restore missed. Chromium, its headless shell,
# and ffmpeg only. On a hit, do not run the browser install. OS packages are
# installed only when the runner is missing the libraries Chromium links.
#
# Installing system dependencies with an apt-get update stalled for about 10
# minutes on 2026-11-30 around 13:03Z, when several pull requests started
# their web shards together. The browser cache had already hit. The libraries
# were already installed. The font packages apt still wanted are not required:
# those shards passed after apt exited 100.
set -euo pipefail

hit="${CACHE_HIT:-false}"
cache_dir="${HOME}/.cache/ms-playwright"

if [ -z "${CACHE_KEY:-}" ]; then
  echo "CACHE_KEY is unset"
  exit 1
fi

echo "playwright-cache-key=${CACHE_KEY}"
echo "playwright-cache-hit=${hit}"

has_dir() {
  compgen -G "${cache_dir}/$1" >/dev/null
}

complete_cache() {
  has_dir 'chromium-*' && has_dir 'chromium_headless_shell-*' && has_dir 'ffmpeg-*'
}

os_deps_present() {
  command -v dpkg >/dev/null 2>&1 && dpkg -s libnss3 libgbm1 libnspr4 >/dev/null 2>&1
}

install_os_deps_if_needed() {
  if os_deps_present; then
    echo "OS deps already present (libnss3, libgbm1, libnspr4); skipping apt"
    return 0
  fi
  echo "OS deps missing; installing Chromium system packages"
  sudo sed -i 's|http://azure.archive.ubuntu.com/ubuntu|https://archive.ubuntu.com/ubuntu|g' /etc/apt/apt-mirrors.txt || true
  # Hosted-runner mirrors flake with exit 100. The browser binary is separate.
  pnpm --filter @hale/web exec playwright install-deps chromium \
    || echo 'playwright install-deps skipped (apt flake)'
}

started=$SECONDS
if [ "${hit}" = "true" ] && complete_cache; then
  echo "Cache hit: skipping playwright install"
else
  echo "Installing Chromium"
  pnpm --filter @hale/web exec playwright install chromium
fi
install_os_deps_if_needed

if [ -d "${cache_dir}" ]; then
  # A restored lock makes a later `playwright install` wait out the lock retry.
  rm -f "${cache_dir}/__dirlock"
fi

if ! complete_cache; then
  echo "Chromium cache is incomplete after install"
  exit 1
fi

echo "Playwright cache directories:"
find "${cache_dir}" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort

extra="$(
  find "${cache_dir}" -mindepth 1 -maxdepth 1 \
    ! -name 'chromium-*' \
    ! -name 'chromium_headless_shell-*' \
    ! -name 'ffmpeg-*' \
    ! -name '.links' \
    -printf '%f\n'
)"
if [ -n "${extra}" ]; then
  echo "Refusing to cache non-Chromium browsers:"
  echo "${extra}"
  exit 1
fi

echo "playwright-install-seconds=$((SECONDS - started))"
