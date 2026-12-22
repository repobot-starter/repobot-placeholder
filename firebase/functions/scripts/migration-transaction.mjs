// Which migration files run outside a transaction, as the platform's deploy
// runner runs them (repobot Infra/CustomerDeployer/migrate-core.mjs): a
// CONCURRENTLY statement (CREATE INDEX CONCURRENTLY, DROP INDEX CONCURRENTLY)
// and ALTER TYPE ... ADD VALUE cannot run inside one. The platform requires
// such a statement to be alone in its file; here, as there, it is sent alone,
// outside BEGIN/COMMIT. Comments and quoted text are ignored.

/** The SQL with comments, string literals and dollar-quoted bodies removed. */
function codeOf(sql) {
    return sql
        .replace(/\$([A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?\$\1\$/g, " ")
        .replace(/'(?:[^']|'')*'/g, " ")
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/--[^\n]*/g, " ")
}

/** Whether a migration file must run outside a transaction. */
export function runsOutsideTransaction(sql) {
    const code = codeOf(sql)
    return /\bCONCURRENTLY\b/i.test(code) || /\bALTER\s+TYPE\b[\s\S]*?\bADD\s+VALUE\b/i.test(code)
}
