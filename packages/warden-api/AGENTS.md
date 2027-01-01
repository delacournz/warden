# @delacour/warden-api

The contract with warden-api: a vendored OpenAPI document holding only the operations the CLI calls, the types generated from it, and a thin typed client.

- `bun run spec:pull` (also at the repo root) takes the contract production serves; `--staging` and `--local [port]` (default 3010) ask those servers, `<url | file>` any other. Never edit `openapi/` or `src/schema.generated.ts`: a contract that is wrong is fixed in warden-api, not here.
- `bun run spec:pull:local [folder]` (also at the repo root) takes the file on disk in a local warden-monorepo checkout, no server needed, by default `../warden-monorepo` beside the main checkout. Local only.
- The types check requests at compile time only. Replies come from older and newer servers: the caller reads them as `unknown` and parses them.
- The document and the generator are dev only: never export them, the CLI would bundle them.
