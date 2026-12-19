---
paths:
  - "firebase/functions/src/**/*.ts"
---

<!-- Generated from .cursor/rules/idempotency-key-origin.mdc by scripts/sync-agent-rules.mjs; edit the .mdc and rerun npm run sync:agent-rules. -->

> Idempotency keys must originate at caller boundary

# Idempotency Key Origin

- Treat `idempotencyKey` as a caller-provided contract: clients generate it, GraphQL passes it through, services hand it to `idempotentInsertAndGet`.
- Do not generate new idempotency keys inside normal service write paths.
- Internal key generation is allowed only for explicit internal fan-out operations with documented rationale.

```typescript
// ❌ Avoid (inside a service)
idempotencyKey: crypto.randomUUID()

// ✅ Prefer
idempotencyKey: input.idempotencyKey
```
