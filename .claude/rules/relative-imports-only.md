<!-- Generated from .cursor/rules/relative-imports-only.mdc by scripts/sync-agent-rules.mjs; edit the .mdc and rerun npm run sync:agent-rules. -->

> Enforce relative imports within packages; never import from src/ roots

# Relative Imports Only

- Within a package, always use relative import paths (`./`, `../`).
- Never generate imports that start with `src/` or `test/`.
- Across packages, import from the package name (`@base/core`, `@base/design-system`), never deep paths.
