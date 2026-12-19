# Claude Code

@AGENTS.md

Path-scoped coding rules load from `.claude/rules/` when you read or edit a
matching file. They are generated from `.cursor/rules/` (the source of
truth, shared with Cursor): edit the `.mdc` file, then run
`npm run sync:agent-rules`. Project permission defaults are in
`.claude/settings.json`; `docs/agent-files.md` says why.
