# Native upstream fixture setup (macOS arm64)

The adapter needs a dedicated temporary root, Python 3.14, uv, Node, clang, make, and network access. Use only a fresh empty root and never put it inside the pinned checkout. The following documents the successful build; archive hashes verify the exact downloaded bytes, and lock hashes verify Python packages.

```sh
export TERRAPOD_NATIVE_FIXTURE_ROOT="$(mktemp -d /private/tmp/tpconf-native.XXXXXXXX)"
export UV_CACHE_DIR="$TERRAPOD_NATIVE_FIXTURE_ROOT/uv-cache"
cd "$TERRAPOD_NATIVE_FIXTURE_ROOT"
curl -fL -o postgres.tar.bz2 https://ftp.postgresql.org/pub/source/v16.11/postgresql-16.11.tar.bz2
curl -fL -o redis.tar.gz https://download.redis.io/releases/redis-7.4.7.tar.gz
printf '%s\n' '6deb08c23d03d77d8f8bd1c14049eeef64aef8968fd8891df2dfc0b42f178eac  postgres.tar.bz2' 'c97e57b0df330a9e091cacff012bebe763c275398cf36ff44cdba876814b595b  redis.tar.gz' | shasum -a 256 -c || exit 1
mkdir source
git -C "$PINNED_SOURCE" archive 9f90abaad84d50556ee3bcd705eb9569439b5f35 | tar -xf - -C source
tar -xf postgres.tar.bz2
tar -xf redis.tar.gz
(cd postgresql-16.11 && ./configure --prefix="$TERRAPOD_NATIVE_FIXTURE_ROOT/pg" --without-readline --without-icu && make -j4 && make install)
(cd redis-7.4.7 && make -j4 BUILD_TLS=no)
uv venv --python /opt/homebrew/bin/python3.14 "$TERRAPOD_NATIVE_FIXTURE_ROOT/venv"
uv pip install --python "$TERRAPOD_NATIVE_FIXTURE_ROOT/venv/bin/python" poetry==1.8.4 poetry-plugin-export
(cd source/services && "$TERRAPOD_NATIVE_FIXTURE_ROOT/venv/bin/poetry" check --lock --no-interaction --no-ansi && "$TERRAPOD_NATIVE_FIXTURE_ROOT/venv/bin/poetry" export --only main -f requirements.txt -o "$TERRAPOD_NATIVE_FIXTURE_ROOT/requirements.txt")
uv pip install --python "$TERRAPOD_NATIVE_FIXTURE_ROOT/venv/bin/python" --require-hashes -r "$TERRAPOD_NATIVE_FIXTURE_ROOT/requirements.txt"
```

If files.pythonhosted.org is unreachable, `--index-url https://pypi.tuna.tsinghua.edu.cn/simple` worked here with `--require-hashes` unchanged. The first startup executes migrations and bootstrap in an isolated directory, starts loopback-only servers, then returns ephemeral credentials; its `close()` stops its own processes and removes its run directory. PostgreSQL uses a random SCRAM password; Redis is loopback-only on an ephemeral port. The adapter does not use Docker. After all fixture users have called `close()` and completed, remove the dedicated root if desired. Do not remove a root still in use.

The native adapter rejects a host with `/etc/terrapod/config.yaml` because the pinned service reads that fallback. Keep the native fixture root outside any shared installation.
