# The runner: starts the Agent's sessions in containers and builds devailoop-agent-base. It alone is
# given the Docker socket, which is root-equivalent on the PC it runs on, so it is published as source
# (https://github.com/<owner>/devailoop-runner, under Apache-2.0). This file builds from
# that source alone: the context is the root of the public repository, or of DevAILoop's repository.
#   docker build -f apps/runner/Dockerfile --build-arg DEVAILOOP_VERSION=1.2.3 .

# The BuildKit version whose buildctl the runner carries: the Helm chart's BuildKit image (runner.buildkit.image) and
# deploy/kubernetes/buildkitd.yaml name the same one (a test keeps them equal).
ARG BUILDKIT_VERSION=v0.35.1
# Pinned by digest too (the multi-arch index of that tag), so a moved tag cannot change the buildctl the image carries.
FROM moby/buildkit:${BUILDKIT_VERSION}@sha256:baf6138eb8c37644800c7c913fba051e840ebb9ba13eaf92d92ef9a1712d0b4c AS buildkit

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS bundle
# Everything bundled into the runner (the bundler, the Kubernetes API client and all their dependencies) comes
# from the lockfile of the build context's root: DevAILoop's own, or the public repository's, which
# apps/runner/public/lock.mjs derives from it (a test keeps their versions equal). Frozen, so two builds of
# the same commit bundle the same versions.
# A compiler for the one native file (packages/runner-shared/native), which this stage builds and alone keeps.
RUN apt-get update \
 && apt-get install -y --no-install-recommends gcc libc6-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/runner/package.json apps/runner/package.json
COPY packages/runner-shared/package.json packages/runner-shared/package.json
RUN corepack enable \
 && pnpm install --frozen-lockfile --ignore-scripts --filter @devailoop/runner...
COPY apps/runner apps/runner
COPY packages/runner-shared packages/runner-shared
COPY scripts/third-party-notices.mjs scripts/
RUN node apps/runner/bundle.mjs /out
# The socket buffer cap of the container runtime's relays on Kubernetes (dist/runtime-gate.js loads it from beside itself).
RUN gcc -shared -fPIC -O2 -Wall -Wextra -Werror -I/usr/local/include/node \
      -o /out/dist/socket-buffers.node packages/runner-shared/native/socket-buffers.c \
 && node -e "require('/out/dist/socket-buffers.node')"
# The notices of the open-source packages the install above holds, shipped as /app/THIRD_PARTY_NOTICES. The output has
# no paths or dates, so two builds of one commit match; a licence that is not approved fails the build.
# Only the runner's part of the workspace is installed here, so only that part is listed: pnpm needs the store's index
# file of each package it lists.
RUN node scripts/third-party-notices.mjs /out/THIRD_PARTY_NOTICES --filter '@devailoop/runner...'

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS runner
# CA certificates: the buildx client in this container fetches registry tokens over HTTPS for the builder (FROM node:..., FROM alpine:...).
# socat: the container runtime's bridge (src/container-runtime.ts) runs from this image, outside the session's sandbox.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates socat \
 && rm -rf /var/lib/apt/lists/*
# The runner's own version (semver, independent of the server's); the runner tells the worker, which reports it to the server.
ARG DEVAILOOP_VERSION=dev
ENV DEVAILOOP_VERSION=$DEVAILOOP_VERSION
# The version again as the image's label: a runner that updates itself reads the target's version from the
# signed image (not from the request) to refuse a downgrade. The parity build and the pushed build both pass
# the same build argument, so their configs still match.
LABEL org.opencontainers.image.version=$DEVAILOOP_VERSION
# The runner is published source under Apache-2.0 (LICENSE of the runner repository); a label here is in both builds' configs.
LABEL org.opencontainers.image.licenses=Apache-2.0
# What the ghcr package page links to: the public distribution repository, never the private source repository.
LABEL org.opencontainers.image.source=https://github.com/bytewold/devailoop-dist \
      org.opencontainers.image.url=https://github.com/bytewold/devailoop-dist \
      org.opencontainers.image.title=devailoop-runner \
      org.opencontainers.image.description="DevAILoop runner: starts the Agent sessions of a worker"
COPY --from=docker:28-cli@sha256:625d9431a9f54c5a2bc90f24f0e1c3d55b1349fd857dd85035f98c2c9acbdd4d /usr/local/bin/docker /usr/local/bin/docker
# cosign: the runner checks the signature of the image it updates itself to (src/self-update.ts). Pinned by digest (the index digest in licences/texts/manifest.json),
# as docker:28-cli is. A bump is a reason to regenerate the licence texts (licences/vendor.mjs).
COPY --from=ghcr.io/sigstore/cosign/cosign:v2.5.3@sha256:f1946d0f30fc8e3777b02f2201e02efdba9fe38f4918162f937052fac98e083f /ko-app/cosign /usr/local/bin/cosign
# buildx: the runner builds Environment images with `docker buildx build` in a docker-container builder of its own (src/builder.ts), so the builder's limits apply.
COPY --from=docker:28-cli@sha256:625d9431a9f54c5a2bc90f24f0e1c3d55b1349fd857dd85035f98c2c9acbdd4d /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
# compose: an update on an install with compose.yaml (the server's file) beside compose.override.yaml runs `docker compose up -d`
# from a helper container (src/compose-update.ts). Version 2.24 or later is needed (for `required: false` in env_file).
COPY --from=docker:28-cli@sha256:625d9431a9f54c5a2bc90f24f0e1c3d55b1349fd857dd85035f98c2c9acbdd4d /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
# buildctl: on Kubernetes the runner builds images with `buildctl` against the BuildKit Deployment (src/kubernetes-images.ts).
COPY --from=buildkit /usr/bin/buildctl /usr/local/bin/buildctl
WORKDIR /app
COPY --from=bundle /out/ /app/
# The full licence texts of the Go modules in the binaries above (apps/runner/licences/vendor.mjs; index.txt says how to read them).
COPY apps/runner/licences/texts/ /app/licences/
# The compose file this release carries: the helper replaces the user's unedited compose.yaml with it, pinned to this image.
COPY deploy/worker/compose.yaml /app/compose/compose.yaml
# The notices of what is not an npm package: Node.js, the Debian packages, and the docker CLI, buildx, compose, cosign and
# buildctl copied in above (apps/runner/notices). Versions are read from the binaries; their Apache-2.0 texts are committed
# there. Written to /app/THIRD_PARTY_NOTICES.system and /app/third-party-licenses; the build fails if one is missing.
# The script is mounted, so it is not in the image.
RUN --mount=type=bind,source=apps/runner/notices,target=/notices \
    node /notices/system-notices.mjs devailoop-runner nodejs,debian,docker-cli,docker-buildx,docker-compose,cosign,buildkit
ENV NODE_ENV=production
CMD ["node", "/app/dist/main.js"]
