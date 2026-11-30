# syntax=docker/dockerfile:1.7
# The image `node scripts/xdev-e2e.mjs` runs as each computer (`pc`, `laptop`, `third`) and as the relay. Based on
# scripts/net-qa/packaging/linux/Dockerfile's Node 24 on Debian, without the window libraries: nothing here opens a
# window. Build context: this checkout.

# The mousse-net source: the commit the checkout pins (native/net-helper/ENGINE_COMMIT), or a local checkout's files
# given as the `engine` build context (`--engine <dir>`), which replaces this stage.
FROM rust:1.96.0-bookworm AS engine-git
ARG ENGINE_COMMIT
RUN test -n "$ENGINE_COMMIT" \
 && git clone --quiet --filter=blob:none https://github.com/mousse-agent/mousse-net.git /src \
 && git -C /src checkout --quiet "$ENGINE_COMMIT"
FROM scratch AS engine
COPY --from=engine-git /src /

# The network helper and the relay.
FROM rust:1.96.0-bookworm AS net
RUN apt-get update && apt-get install -y --no-install-recommends libdbus-1-dev pkg-config && rm -rf /var/lib/apt/lists/*
COPY --from=engine / /src
WORKDIR /src
RUN --mount=type=cache,id=xdev-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=xdev-cargo-target,target=/target \
    CARGO_TARGET_DIR=/target cargo build --release --locked -p mousse-helper -p mousse-relay \
 && mkdir -p /out && cp /target/release/mousse-helper /target/release/mousse-relay /out/
# The "needs update" computer's helper: the same commit speaking a protocol minor two below this one, which the
# others refuse as too old (each takes its own minor and the one before). No released mousse-net build is older in
# that way yet, so the harness makes one.
RUN --mount=type=cache,id=xdev-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=xdev-cargo-target-old,target=/target \
    cp crates/mousse-net-core/src/lib.rs /tmp/core-lib.rs \
 && minor=$(sed -n 's/^pub const PROTOCOL_MINOR_VERSION: u64 = \([0-9][0-9]*\);$/\1/p' crates/mousse-net-core/src/lib.rs) \
 && test "$minor" -ge 2 \
 && sed -i "s/^pub const PROTOCOL_MINOR_VERSION: u64 = $minor;$/pub const PROTOCOL_MINOR_VERSION: u64 = $((minor - 2));/" \
      crates/mousse-net-core/src/lib.rs \
 && CARGO_TARGET_DIR=/target cargo build --release --locked -p mousse-helper \
 && mkdir -p /out/old && cp /target/release/mousse-helper /out/old/ \
 && cp /tmp/core-lib.rs crates/mousse-net-core/src/lib.rs

FROM node:24.20.0-bookworm AS app
RUN apt-get update \
 && apt-get install -y --no-install-recommends git iproute2 iptables procps libdbus-1-3 python3 build-essential ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/mousse
COPY package.json package-lock.json ./
RUN --mount=type=cache,id=xdev-npm,target=/root/.npm \
    ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --ignore-scripts --no-audit --no-fund && npm rebuild node-pty
COPY . .
RUN node scripts/build-cli.mjs && node scripts/build-pi-runtime.mjs \
 && npx esbuild scripts/xdev-e2e/driver.ts --bundle --platform=node --format=esm --packages=external \
      --outfile=/opt/mousse/out/xdev-driver.mjs \
 && git config --global user.email xdev@example.test && git config --global user.name xdev
COPY --from=net /out/mousse-helper /opt/mousse/native/net-helper/target/package/mousse-helper
COPY --from=net /out/old/mousse-helper /opt/mousse/native/net-helper/old/mousse-helper
COPY --from=net /out/mousse-relay /usr/local/bin/mousse-relay
# The computers' helper settings are in compose.yml: the relay refuses a MOUSSE_NET_* setting it does not know.
ENV MOUSSE_HOME=/data/home \
    NO_COLOR=1
RUN printf '#!/bin/sh\nexec node /opt/mousse/out/xdev-driver.mjs "$@"\n' > /usr/local/bin/xdev \
 && printf '#!/bin/sh\nexec node /opt/mousse/out/cli/index.js "$@"\n' > /usr/local/bin/mousse-cli \
 && printf '#!/bin/sh\nexec node /opt/mousse/scripts/xdev-e2e/fake-gh.mjs "$@"\n' > /usr/local/bin/gh \
 && chmod 755 /usr/local/bin/xdev /usr/local/bin/mousse-cli /usr/local/bin/gh
ENTRYPOINT ["/bin/sh", "/opt/mousse/scripts/xdev-e2e/entry.sh"]
