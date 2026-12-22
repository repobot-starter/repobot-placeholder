---
paths:
  - "firebase/functions/src/Graphql/**/*.ts"
---

<!-- Generated from .cursor/rules/graphql-no-direct-db-access.mdc by scripts/sync-agent-rules.mjs; edit the .mdc and rerun npm run sync:agent-rules. -->

> GraphQL resolvers must not access databases directly

# GraphQL Resolver DB Boundary

- Do not import `Data/*` database modules in resolver files for query execution.
- Importing `Data/*` types/enums for typing is allowed; executing queries is not.
- Resolver data access must go through service methods and the dataloaders on `GraphqlRequestContext`.

## Allowed

```typescript
const project = await projectService.getProjectByIdOrThrow({ projectId: id })
const user = await context.userDataloader.load(project.createdByUserId)
```

## Avoid

```typescript
const project = await projectDb.query.projectsTable.findFirst({ where: eq(projectsTable.id, id) })
```
