---
paths:
  - "firebase/functions/src/**/*.ts"
---

<!-- Generated from .cursor/rules/authorization.mdc by scripts/sync-agent-rules.mjs; edit the .mdc and rerun npm run sync:agent-rules. -->

> Two-layer authorization - Apollo execution gate plus per-resource service checks

# Authorization

- Layer 1 is the Apollo plugin gate in `src/Graphql/GraphqlServer.ts`: every root Query/Mutation field declares who may call it (`ownData()`, `memberOnly("check")`, `stateless()`, `operatorOnly()`, `publicField(reason)` from `src/Graphql/GraphqlAuthorization.ts`) in an `xyzAuthorization` export next to its resolvers, registered in `GraphqlResolvers.ts`. A field with no rule is refused and `test/Graphql/RootFieldAuthorizationTest.ts` fails. Never weaken the gate; change the field's rule.
- Sign-up is open, so signed-in is not authorization: fields that read or write across users or accounts are `operatorOnly()` (`OPERATOR_EMAILS`, empty by default); everything else is scoped to the caller's own rows or to a resource they are a member of. Never take a user, account or organisation id from arguments as proof of access.
- Layer 2 (authorization) lives in services, never resolvers: mutating service methods take `actingUserId` on their request object and check membership/roles up front (exemplar: `ProjectService.updateProject` → `requireProjectRole`).
- Resolvers only translate `context.principal` into `actingUserId`, throwing `UNAUTHENTICATED` when there is no application user.
- `UNAUTHENTICATED` = unknown caller; `PERMISSION_DENIED` = known caller, insufficient role. Never swap them.
- New restricted domains need blackbox tests for: anonymous, non-member, insufficient role, allowed role (see `test/Project/AuthorizationTest.ts`).
- Full guide: `docs/authorization.md`.
