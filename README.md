# CAD Studio

Agentic 3D Parametric CAD Studio powered by build123d, Three.js & Pocket Cloud AGY

Part of the [Pocket Cloud](https://github.com/tekjanson/pocket-cloud-public) heterogeneous cluster ecosystem. Runs both **standalone** (via vendored `vendor/pocket-cloud-sdk` or `@pocket-cloud/sdk`) and **cluster-hosted** via Pocket Cloud (`./scripts/clusterctl apps deploy cad-studio`).

## Quick Start (Standalone)

```bash
# Optional runtime overrides:
# export HOST=127.0.0.1        # bind loopback only for single-host / SSH-tunnel / reverse-proxy use
# export POCKET_CLOUD_SDK_DIR=/path/to/pocket-cloud-public/shared
# export POCKET_CLOUD_DATA_DIR=~/.cluster/data
# export POCKET_CLOUD_SITE_CONFIG=none
# export CLUSTER_AGENT_URL=http://127.0.0.1:8080

npm start
```

- Default port: `3500` (base path `/cad-studio`, binds `HOST` or `0.0.0.0` for trusted LAN/Tailscale access — set `HOST=127.0.0.1` when running behind a reverse proxy or on an untrusted network)
- Health endpoint: `GET /cad-studio/api/health`

## Verification

```bash
npm test
```
