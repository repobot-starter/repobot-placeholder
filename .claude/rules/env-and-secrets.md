<!-- Generated from .cursor/rules/env-and-secrets.mdc by scripts/sync-agent-rules.mjs; edit the .mdc and rerun npm run sync:agent-rules. -->

> Environment variables and secrets handling

# Environment Variables and Secrets

- `env.manifest.json` at the repo root is the single source of truth for every environment variable. A new variable is added in one change to: the manifest, the package's zod env schema, and the package's `.env.example`.
- Never commit `.env` files (only `.env.example` templates). Never put secrets in `VITE_`-prefixed variables — they ship to the browser.
- Secret values live in GCP Secret Manager (deployed), GitHub environment secrets (CI/deploy), or generated locals from `npm run bootstrap:env`. Never inline them in code, config, or docs.
- `AUTH_MODE=local` is an emulator-only convenience; deployed boot refuses it by design. Never weaken that check.
