# {{project_name}}

Started from the DevRounds `web-app` blueprint.

```
pnpm install
pnpm db:up
pnpm dev
```

`GET http://127.0.0.1:3000/health` answers `{ "status": "ok", "database": true }` when the database is up.
Checks: `pnpm typecheck`, `pnpm lint`, `pnpm test`.
