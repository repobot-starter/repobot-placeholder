// The kernel's runner (firebase/functions/scripts/migrate.ts) runs the files
// deploys run outside a transaction outside one too, so `npm run migrate`
// and project CI apply what a deploy applies.

import assert from "node:assert/strict"
import { test } from "node:test"
import { runsOutsideTransaction } from "../firebase/functions/scripts/migration-transaction.mjs"

test("CONCURRENTLY and ALTER TYPE ... ADD VALUE run outside a transaction", () => {
    for (const sql of [
        "CREATE INDEX CONCURRENTLY notes_owner_idx ON notes (owner_id);",
        "-- why\ncreate unique index concurrently if not exists notes_key ON notes (key)",
        "DROP INDEX CONCURRENTLY notes_old_idx;",
        "ALTER TYPE mood ADD VALUE 'calm';",
    ]) {
        assert.equal(runsOutsideTransaction(sql), true, sql)
    }
})

test("everything else runs in a transaction, words in comments and strings included", () => {
    for (const sql of [
        "CREATE TABLE notes (id text PRIMARY KEY);",
        "CREATE INDEX notes_owner_idx ON notes (owner_id); -- not CONCURRENTLY: a new table",
        "/* CONCURRENTLY later */ ALTER TABLE notes ADD COLUMN body text;",
        "INSERT INTO notes VALUES ('created concurrently');",
        "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN RAISE NOTICE 'concurrently'; END $$;",
    ]) {
        assert.equal(runsOutsideTransaction(sql), false, sql)
    }
})
