#!/usr/bin/env bash
# Run Flagsmith's own experimentation unit tests inside the pinned 2.295.2 image, against a
# throwaway Postgres, with the patched services.py and test_services.py mounted over the image's
# copies. Nothing is built; test-only packages are installed into the throwaway container.
#
#   run-pytest.sh <flagsmith checkout> <patched services.py or "stock"> <test_services.py> <out log> [pytest args...]
#
# Needs Docker. On the shared machine, hold the lab lock first. Cleans up its containers.
set -u
REF=$1; SERVICES=$2; TESTS=$3; LOG=$4; shift 4
IMAGE='docker.flagsmith.com/flagsmith/flagsmith:2.295.2@sha256:48905c664152d8ae2c843ec9cee72ff197e7caff6e91b959bb851a235915ea35'
NET=hc-srm-pytest; PG=hc-srm-pytest-pg
export MSYS_NO_PATHCONV=1
win() { cygpath -m "$1" 2>/dev/null || echo "$1"; }
cleanup() { docker rm -f "$PG" >/dev/null 2>&1; docker network rm "$NET" >/dev/null 2>&1; }
cleanup
docker network create "$NET" >/dev/null
docker run -d --name "$PG" --network "$NET" -m 384m -e POSTGRES_PASSWORD=password -e POSTGRES_DB=flagsmith \
  postgres:15.5-alpine -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c shared_buffers=64MB >/dev/null
for i in $(seq 1 60); do docker exec "$PG" pg_isready -U postgres -d flagsmith >/dev/null 2>&1 && break; sleep 1; done

mounts=(-v "$(win "$REF/api/tests"):/app/tests:ro" -v "$(win "$TESTS"):/app/tests/unit/experimentation/test_services.py:ro")
[ "$SERVICES" != stock ] && mounts+=(-v "$(win "$SERVICES"):/app/experimentation/services.py:ro")
mounts+=(-v "$(win "$REF/experimentation"):/experimentation:ro")
for f in pyproject.toml; do [ -f "$REF/api/$f" ] && mounts+=(-v "$(win "$REF/api/$f"):/app/$f:ro"); done

docker run --rm --network "$NET" -m 1536m -u 0 -e HOME=/tmp --entrypoint sh "${mounts[@]}" \
  -e TEST_DATABASE_URL="postgresql://postgres:password@$PG:5432/flagsmith" \
  -e DATABASE_URL="postgresql://postgres:password@$PG:5432/flagsmith" \
  -e DJANGO_SETTINGS_MODULE=app.settings.test -e EXPERIMENTATION_ENABLED=true \
  "$IMAGE" -c '
    set -e
    cd /app
    PY=$(command -v python || command -v python3)
    $PY -m pip --version >/dev/null 2>&1 || $PY -m ensurepip >/dev/null
    CV=$($PY -c "import importlib.metadata as m; print(m.version(\"flagsmith-common\"))")
    $PY -m pip install -q --disable-pip-version-check \
      "pytest>=9.0.3,<9.1" "pytest-django>=4.8,<4.9" "pytest-mock>=3.10,<3.11" "pytest-structlog>=1.1,<2" \
      "pytest-lazy-fixtures>=1.4,<2" "pytest-xdist>=3.6.1,<3.7" "pytest-freezegun>=0.4.2,<0.5" setuptools \
      "responses>=0.22,<0.23" "pytest-responses>=0.5.1,<0.6" "requests-mock>=1.11,<2" "pyfakefs>=6,<7" \
      "moto>=4.1.3,<4.2" "django-test-migrations>=1.2,<2" "mypy-boto3-dynamodb>=1.33,<2" "mypy-boto3-s3>=1.36,<2" "boto3-stubs>=1.36.20,<1.37" "django-extensions>=3.2.3,<4" "pyjwt>=2.13.0" "flagsmith-common[test-tools]==$CV" 2>&1 | tail -3
    $PY -m pytest -p no:cacheprovider '"$*"'
  ' >"$LOG" 2>&1
code=$?
cleanup
echo "exit $code"
exit $code
