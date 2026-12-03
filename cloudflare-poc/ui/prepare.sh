#!/bin/sh
set -eu
cd "$(dirname "$0")"
commit=9f90abaad84d50556ee3bcd705eb9569439b5f35
sha=1964ab255f385b73ea2d7f77795c7c3a13a425a060dd56e10722fbc27b636755
mkdir -p build
archive=${TERRAPOD_ARCHIVE:-build/upstream.tar.gz}
if [ ! -f "$archive" ]; then
  curl -fL "https://codeload.github.com/mattrobinsonsre/terrapod/tar.gz/$commit" -o "$archive"
fi
printf '%s  %s\n' "$sha" "$archive" | shasum -a 256 -c -
rm -rf build/web
mkdir -p build/web
tar -xzf "$archive" --strip-components=2 -C build/web "terrapod-$commit/web"
cp worker.ts routes.mjs vite.config.mts cloudflare.config.ts build/web/
cp package-lock.json build/web/package-lock.json
# Standalone emits a Node server and conflicts with the Workers build output.
node prepare-config.cjs
node -e 'const fs=require("fs"); const p="build/web/package.json"; const j=JSON.parse(fs.readFileSync(p)); Object.assign(j.dependencies,{next:"16.4.5",vinext:"1.4.7",vite:"8.4.1","@cloudflare/vite-plugin":"2.0.0-rc.8",cf:"1.0.0-rc.7","@vitejs/plugin-rsc":"0.5.41"}); fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n")'
cd build/web
npm ci --no-audit --no-fund
