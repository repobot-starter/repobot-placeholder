-- Live tables (docs/live.md "Tables"): one pg_notify('live', ...) per
-- statement on a table that calls kernel_live_enable('<table>') in its
-- migration. Delivered at commit to the kernel pool's connections, which
-- publish "changed" to the table's topics (Services/Live/LiveListener.ts).
--
-- The payload is {"t": table, "ids": [...]} with up to 20 row ids (the
-- table's "id" column); a statement touching more sends {"t": table} only.
-- Never edit this file after it ships: add a new migration instead.

CREATE OR REPLACE FUNCTION kernel_live_notify() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    ids text[];
BEGIN
    SELECT array_agg(id) INTO ids FROM (SELECT live_rows.id::text AS id FROM live_rows LIMIT 21) AS named;
    IF ids IS NULL THEN
        RETURN NULL; -- the statement touched no rows
    END IF;
    IF array_length(ids, 1) > 20 THEN
        PERFORM pg_notify('live', json_build_object('t', TG_TABLE_NAME)::text);
    ELSE
        PERFORM pg_notify('live', json_build_object('t', TG_TABLE_NAME, 'ids', ids)::text);
    END IF;
    RETURN NULL;
END
$$;

-- Installs the three statement-level triggers (transition tables need one
-- trigger per event). Safe to call again.
CREATE OR REPLACE FUNCTION kernel_live_enable(target regclass) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    name text := (SELECT relname FROM pg_class WHERE oid = target);
BEGIN
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %s', name || '_live_insert', target);
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %s', name || '_live_update', target);
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %s', name || '_live_delete', target);
    EXECUTE format(
        'CREATE TRIGGER %I AFTER INSERT ON %s REFERENCING NEW TABLE AS live_rows '
        'FOR EACH STATEMENT EXECUTE FUNCTION kernel_live_notify()', name || '_live_insert', target);
    EXECUTE format(
        'CREATE TRIGGER %I AFTER UPDATE ON %s REFERENCING NEW TABLE AS live_rows '
        'FOR EACH STATEMENT EXECUTE FUNCTION kernel_live_notify()', name || '_live_update', target);
    EXECUTE format(
        'CREATE TRIGGER %I AFTER DELETE ON %s REFERENCING OLD TABLE AS live_rows '
        'FOR EACH STATEMENT EXECUTE FUNCTION kernel_live_notify()', name || '_live_delete', target);
END
$$;
