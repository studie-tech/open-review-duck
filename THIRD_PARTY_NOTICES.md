# Third-party notices

ReviewDuck incorporates open-source packages under their respective licenses.
The authoritative dependency set and license metadata are captured by the SPDX
or CycloneDX SBOM attached to every published image.

Major runtime dependencies include Next.js and React (MIT), Clerk SDKs (MIT),
tRPC (MIT), Drizzle ORM (Apache-2.0), AI SDK (Apache-2.0), Model Context
Protocol SDK (Apache-2.0), Vercel Workflow and Postgres World packages
(Apache-2.0), UploadThing SDKs (MIT), Sentry SDKs (MIT), XState (MIT),
PostgreSQL, Tree-sitter and the language grammars under their distributed
upstream licenses, Hono (MIT), Zod (MIT), and Valibot (MIT).
ReviewDuck does not relicense third-party works; consult the release SBOM and
the corresponding upstream package for exact versions and license text.

ReviewDuck also vendors the code-review rulebooks and their path-matching map
from Alibaba's Open Code Review (Apache-2.0) under
`src/server/review/deep/rulebooks/`. That directory carries the Apache-2.0
license text and a NOTICE recording the upstream commit and every modification.
