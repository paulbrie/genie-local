# codex-box: the image Codex works in (README.md). Build it with `codex-box build`
# (docker build --network host: the box itself never has a network).
#
# What is in it: Node 24 and npm (the projects' checks), git, ripgrep, CA
# certificates, Codex and its code-mode host, and the entrypoint. No compiler, curl, ssh, python,
# yarn or corepack; no setuid programs; no user 1000.

# Node 24.22.2 on Debian 13 (trixie), pinned by digest.
ARG BASE=node:24-trixie-slim@sha256:6418e1ff99a5db6608cd55a020036dde6b7d18df9a0b7e44209b4ef5891766fb

FROM ${BASE} AS codex
# this stage's images are build cache only: `codex-box build` removes them
LABEL codex-box.stage=fetch
# Codex 0.177.4, static musl builds from OpenAI's GitHub release (fetched with
# Node: the image has no curl): codex itself and its code-mode host (models
# whose metadata asks for "code mode" call their tools through it; without it
# they fail closed). For each, the archive's sha256 is GitHub's digest of the
# asset and the binary's is that of the 0.177.4 already installed on this
# server (the same build). Any mismatch fails the build.
ARG RELEASE=https://github.com/openai/codex/releases/download/rust-v0.177.4
RUN set -eux; \
    fetch() { node -e 'fetch(process.argv[1]).then(async (r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); require("fs").writeFileSync(process.argv[2], Buffer.from(await r.arrayBuffer())); })' "$1" "$2"; }; \
    fetch "$RELEASE/codex-x86_64-unknown-linux-musl.tar.gz" /tmp/codex.tar.gz; \
    fetch "$RELEASE/codex-code-mode-host-x86_64-unknown-linux-musl.tar.gz" /tmp/host.tar.gz; \
    printf '%s  %s\n' \
        ce7f935d57c42f85e579062da33705e99bd1f88dd174d2abd866db077e63d22c /tmp/codex.tar.gz \
        cef25d7c09536ee5cf7584e8fb0ace45c8ea589079919c6fcdc1dcca9a8190ae /tmp/host.tar.gz | sha256sum -c -; \
    tar -xzf /tmp/codex.tar.gz -C /tmp codex-x86_64-unknown-linux-musl; \
    tar -xzf /tmp/host.tar.gz -C /tmp codex-code-mode-host-x86_64-unknown-linux-musl; \
    printf '%s  %s\n' \
        3a06dba71debee8e224a2456767df20081b94478eae5341af05a8ba5f132885f /tmp/codex-x86_64-unknown-linux-musl \
        474a5207b4124f527318bf391460727269e56a9654238f412009926824e62052 /tmp/codex-code-mode-host-x86_64-unknown-linux-musl | sha256sum -c -; \
    mkdir /out; \
    install -m 0755 /tmp/codex-x86_64-unknown-linux-musl /out/codex; \
    install -m 0755 /tmp/codex-code-mode-host-x86_64-unknown-linux-musl /out/codex-code-mode-host

FROM ${BASE}
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends git ripgrep ca-certificates; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/* /var/cache/debconf/*-old /var/log/*; \
    rm -rf /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
        /usr/local/bin/corepack /usr/local/lib/node_modules/corepack; \
    userdel -r node; \
    groupadd -g 61000 box; \
    useradd -u 61000 -g 61000 -M -d /home/box -s /bin/bash box; \
    find / -xdev -type f -perm /6000 -exec chmod ug-s {} +; \
    mkdir -p /box /run/egress /usr/local/lib/codex-box
COPY --from=codex /out/codex /out/codex-code-mode-host /usr/local/bin/
COPY box/entry.sh box/forward.mjs /usr/local/lib/codex-box/
RUN chmod 0755 /usr/local/lib/codex-box/entry.sh; \
    chmod 0644 /usr/local/lib/codex-box/forward.mjs
LABEL codex-box.recipe="1" codex-box.codex="0.177.4"
ENV HOME=/home/box CODEX_HOME=/box/codex SHELL=/bin/bash
USER 61000:61000
WORKDIR /box
ENTRYPOINT ["/usr/local/lib/codex-box/entry.sh"]
