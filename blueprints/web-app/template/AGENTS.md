# {{project_name}}

A web app started from the DevRounds `web-app` blueprint: Fastify, Kysely on Postgres, TypeBox, `node:test`, biome.

## Layers

`routes → services → db`. A route calls services and never the database; a service calls the database and never a
route; `db` imports neither. The web package imports only `src/api-types.ts`. `src/boundaries.test.ts` and the
conventions in `devrounds/conventions.yaml` enforce this.

## Commands

- `pnpm typecheck`, `pnpm lint`, `pnpm test`: the three checks of the gate (`devrounds/gate.yaml`).
- `pnpm db:up` starts Postgres; `pnpm dev` starts the API on port 3000.

## Modules

A module is a folder `src/modules/<id>/` with an `index.ts` that `src/modules.ts` loads at start: it adds its routes
and its own migrations and edits no other file. DevRounds adds one through a pull request
(`devrounds project module add <id>`). Installed with the first commit:

<!-- devrounds:modules begin -->
{{modules}}
<!-- devrounds:modules end -->
