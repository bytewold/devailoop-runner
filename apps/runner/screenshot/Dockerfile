# devailoop-screenshot: a headless Chromium that takes a screenshot of each design variant the brainstorm chat
# writes (standalone HTML/CSS, from a model, so untrusted). Kept apart from devailoop-agent-base so that normal
# Runs do not get bigger. It needs no display: Chromium runs headless. It is published beside the runner
# image (.github/workflows/images.yml) with the runner's version and the same signature, and a runner pulls it
# the first time a screenshot is asked for. Built with apps/runner as the context (Dockerfile.dockerignore keeps it to
#   what this file names), so that it can use notices/:
#   docker build -f apps/runner/screenshot/Dockerfile apps/runner
FROM node:24-bookworm-slim
# Built from the runner's open source, so under its licence (the LICENSE of the runner repository).
LABEL org.opencontainers.image.licenses=Apache-2.0
# What the ghcr package page links to: the public distribution repository, never the private source repository.
LABEL org.opencontainers.image.source=https://github.com/bytewold/devailoop-dist \
      org.opencontainers.image.url=https://github.com/bytewold/devailoop-dist \
      org.opencontainers.image.title=devailoop-screenshot \
      org.opencontainers.image.description="DevAILoop screenshot image: a headless browser for design variants"
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers \
    PLAYWRIGHT_SKIP_BROWSER_GC=1
WORKDIR /app
RUN npm install --no-save --no-audit --no-fund playwright-core@1.54.2 \
 && npx playwright-core install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm
COPY --chmod=644 screenshot/shoot.mjs /app/shoot.mjs
# The notices of what is not an npm package: Node.js, the Debian packages (with those `--with-deps` added), playwright-core and
# Chromium (apps/runner/notices). Written to /app/THIRD_PARTY_NOTICES.system and /app/third-party-licenses; the build fails if a
# licence text is missing. The script is mounted, so it is not in the image.
RUN --mount=type=bind,source=notices,target=/notices \
    node /notices/system-notices.mjs devailoop-screenshot nodejs,debian,playwright-core,chromium
# Chromium's credits and the versions they were taken from (licences/vendor.mjs chromium).
COPY screenshot/licences/ /app/licences/
USER 1001:1001
ENTRYPOINT ["node", "/app/shoot.mjs"]
