---
paths:
  - "web/app/src/**/*.ts"
  - "web/app/src/**/*.tsx"
---

<!-- Generated from .cursor/rules/gql-documents-placement.mdc by scripts/sync-agent-rules.mjs; edit the .mdc and rerun npm run sync:agent-rules. -->

> Keep gql documents out of View files in web/app

# Frontend GraphQL Document Placement

- GraphQL operation documents live only in `web/app/src/Graphql/Operations/Gql/`. Never place `gql` template blocks in View/UI files.
- Views import the generated typed hooks (from codegen) — run `npm run codegen` after adding operations.
- Import `@base/design-system` and `@base/core` from their package roots only; no deep `src/` imports across packages.
