/** Whether a migration file must run outside a transaction (CONCURRENTLY, ALTER TYPE ... ADD VALUE). */
export function runsOutsideTransaction(sql: string): boolean
