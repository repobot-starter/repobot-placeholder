// Capability declaration check ("doctor"): app code that uses a platform
// kernel client must declare the capability in repobot.deploy.json. The
// rules and the check are kernel-owned, in
// scripts/capabilities/verify-capability-declarations.mjs (a pristine
// surface, kept current by kernel refreshes). Keep this file a re-export.
//
// Usage:
//   node scripts/verify-capability-declarations.mjs [repoRoot]   # exit 1 on mismatch

import { fileURLToPath } from "node:url"
import { main } from "./capabilities/verify-capability-declarations.mjs"

export * from "./capabilities/verify-capability-declarations.mjs"

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    main()
}
