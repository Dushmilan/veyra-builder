# Veyra Builder — localhost control plane for customized VEYRA previews.

## Ports (never collide with VEYRA dev 5433/6379/9000)

- Builder UI: `localhost:4000`
- Builder Postgres: `5440`, Redis: `6385`, MinIO: `9010` (api) / `9011` (console)

## Quick start

```bash
npm install
npm run test
docker compose -f deploy/docker-compose.builder.yml up -d
npm run dev   # serves localhost:4000
```
