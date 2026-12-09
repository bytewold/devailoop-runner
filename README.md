# devailoop-runner

The runner of DevAILoop: the one service of a worker PC that is given the Docker socket. The socket is root-equivalent on the PC, so the runner never downloads code at run time, and its source is published here for you to audit. Everything else from DevAILoop stays private.

The image is built from exactly this source (`apps/runner/Dockerfile`) and published as `ghcr.io/<owner>/devailoop-runner:<version>`, the only public DevAILoop image whose source is published (the server image is licensed by DevAILoop's own licence). Each release of this repository is a tag `v<version>`, the version of the image. Your `deploy/worker/compose.yaml` pins the runner by that version; to update, change the pin.

| Path | What it is |
| --- | --- |
| `apps/runner/src` | The runner: what it accepts from the worker, and every `docker` command it builds |
| `apps/runner/seccomp/agent.json` | The system-call filter of the Agent's containers |
| `apps/runner/src/agent-base.ts`, `apps/runner/agent-base` | The `devailoop-agent-base` image the runner builds on your PC |
| `apps/runner/Dockerfile`, `apps/runner/bundle.mjs` | The image build |
| `packages/runner-shared` | The few definitions the runner shares with DevAILoop |
| `docker/worker-entrypoint.mjs` | The worker container's entrypoint, which fetches the worker's code from your server |
| `docker/worker.Dockerfile` | The worker image, as one file: `docker build -f docker/worker.Dockerfile` (see `docs/kubernetes-worker.md` in DevAILoop's docs) |
| `deploy/helm/devailoop-worker` | The Helm chart that runs a worker on Kubernetes, with the image you build and push to your own registry |
| `docker/check-image-source.sh` | The check that the image holds no other DevAILoop code |

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
docker build -f apps/runner/Dockerfile --build-arg DEVAILOOP_VERSION=dev -t devailoop-runner .
docker/check-image-source.sh devailoop-runner
```

## Licence

This repository is under the Apache License, Version 2.0 (`LICENSE`). So are the `devailoop-runner` and `devailoop-screenshot` images built from it. The rest of DevAILoop is under a proprietary licence and is not published here. Third-party notices are in `/app/THIRD_PARTY_NOTICES` (npm packages) and `/app/THIRD_PARTY_NOTICES.system` (everything else, with its texts in `/app/third-party-licenses`) in the image; `apps/runner/notices` generates the second.

This repository is written by DevAILoop's release workflow; changes are not taken here.

The image carries the full licence texts of the third-party programs in it, in `/app/licences`; see "Third-party licences in the images" in DevAILoop's `docs/verify-images.md`.
