# The ONE image: every role of the game runs from it, selected by ROLES.
#   docker build -f deploy/Dockerfile --build-arg COMMIT=$(git rev-parse HEAD) -t fto .
#   docker run -e ROLES=shell -e PORT=8080 ... fto
#
# Node is pinned by digest (journal replay is defined on the exact runtime). The build computes the buildId
# from that digest and the server bundle's hash (deploy/build/stamp.mjs).
# The dump role needs pg_dump of the server's major: the PGDG postgresql-client-18 is installed beside Node.
# The allocator is jemalloc, for a game that sleeps: glibc keeps what an ended isolate freed, 450 MB of it, and the
# settings that make it give that back slow the wake down. jemalloc returns it within seconds, but only with its
# background thread: by itself it looks for what to return when something is allocated, and asleep nothing is.
# (thp:never: on a host that hands out 2 MB pages unasked, one small thing in use keeps the whole page billed.)
# Baked data is NOT in the image: game reads its ground from the packs bucket by range and shell loads the boot
# pack from it at start. The definitions game reads are the client build's own copy, so the two cannot differ.

ARG NODE_IMAGE=node:24.16.0-bookworm-slim@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --ignore-scripts && npm rebuild esbuild
COPY . .
RUN node deploy/build/build-server.mjs --out=/out/server \
 && node tools/dev/build-client.mjs --target=ci \
 && mkdir -p /out && cp -r out/ci/client /out/client \
 && find /out/client -name '*.map' -delete \
 && if grep -rl 'sourceMappingURL' /out/client --include='*.js' --include='*.css'; then echo 'a source map reference reached the image' >&2; exit 1; fi \
 && cp deploy/build/stamp.mjs /out/server/stamp.mjs
# The hashed files of the builds before stay beside the new ones, for the pages that are still open. Railway names the page
# it is replacing, and the deployment: with that each deploy asks anew, where a cached layer would keep the files of long ago.
ARG RAILWAY_PUBLIC_DOMAIN=
ARG RAILWAY_DEPLOYMENT_ID=
RUN node deploy/build/keep-previous.mjs --from="$RAILWAY_PUBLIC_DOMAIN" --into=/out/client

FROM ${NODE_IMAGE}
ARG NODE_IMAGE
ARG COMMIT=unknown
# The PGDG signing key is checked by its fingerprint (the key PostgreSQL publishes for apt.postgresql.org). The
# client is held to its major and to no build: PGDG's index drops old builds, and with a pinned one gone no commit
# could be deployed, rolled back to, or wipe and restore a universe.
ARG PGDG_KEY_FPR=B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg libjemalloc2 \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc \
 && fpr="$(gpg --show-keys --with-colons /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc | awk -F: '/^fpr:/ {print $10; exit}')" \
 && if [ "$fpr" != "$PGDG_KEY_FPR" ]; then echo "the PGDG signing key has fingerprint $fpr, expected $PGDG_KEY_FPR" >&2; exit 1; fi \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client-18 \
 && apt-get purge -y curl gnupg && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /out/server /app/server
COPY --from=build /out/client /app/client
# boot-manifest.json and pack-sets.json are written by the upload tool (tools/pack/cli.ts upload); a shell
# without them fails its health check by design.
COPY deploy/*.json /app/deploy/
RUN node /app/server/stamp.mjs --bundle=/app/server/main.mjs --node-digest="${NODE_IMAGE##*@}" --commit="${COMMIT}"
ENV NODE_ENV=production \
    STATIC_DIR=/app/client \
    DEFS_DIR=/app/client/defs \
    BOOT_MANIFEST=/app/deploy/boot-manifest.json \
    PACK_SETS_FILE=/app/deploy/pack-sets.json \
    PG_DUMP=/usr/lib/postgresql/18/bin/pg_dump \
    LD_PRELOAD=libjemalloc.so.2 \
    MALLOC_CONF=background_thread:true,thp:never
USER node
EXPOSE 8080
# (--expose-gc: the game collects its garbage once when it falls asleep, server/roles/game.ts.)
CMD ["node", "--expose-gc", "/app/server/main.mjs"]
