// `add table <name>`: the SQL migration, the Drizzle mirror, the domain's
// database module and the row-id prefix: the four places a table lives
// (docs/migrations-and-db.md, docs/adding-a-domain.md steps 1-2).

import { camel, entityOfTable, pascal, requireDomain, requireMatch } from "./names.mjs"
import { migrationFiles, nextMigrationName } from "./migrations.mjs"
import { addImport, escapeRegExp, PATHS, renderTemplate, ScaffoldError } from "./project.mjs"

/** Column types: SQL type, Drizzle builder, and the defaults each accepts. */
const TYPES = {
    text: { sql: "text", builder: (c) => `text("${c}")`, imp: "text" },
    integer: { sql: "integer", builder: (c) => `integer("${c}")`, imp: "integer", defaults: "integer" },
    bigint: { sql: "bigint", builder: (c) => `bigint("${c}", { mode: "number" })`, imp: "bigint", defaults: "integer" },
    boolean: { sql: "boolean", builder: (c) => `boolean("${c}")`, imp: "boolean", defaults: "boolean" },
    numeric: { sql: "numeric", builder: (c) => `numeric("${c}")`, imp: "numeric" },
    double: { sql: "double precision", builder: (c) => `doublePrecision("${c}")`, imp: "doublePrecision" },
    date: { sql: "date", builder: (c) => `date("${c}")`, imp: "date" },
    timestamptz: {
        sql: "timestamptz",
        builder: (c) => `timestamp("${c}", { withTimezone: true })`,
        imp: "timestamp",
        defaults: "now",
    },
    jsonb: { sql: "jsonb", builder: (c) => `jsonb("${c}")`, imp: "jsonb" },
}
const TYPE_ALIASES = { int: "integer", bool: "boolean", float: "double", timestamp: "timestamptz", json: "jsonb" }
const AUTO_COLUMNS = new Set(["id", "row_created_at", "row_updated_at"])
const COLUMN_EXAMPLE =
    'name:type, comma-separated, for example --columns "repo:text, day:date, views:integer=0, note:text?" ' +
    `(types: ${Object.keys(TYPES).join(", ")}; "?" = nullable; "=" default: a number, true/false, or now)`

/** Parses `--columns "repo:text, day:date, views:integer=0, note:text?"`. */
export function parseColumns(spec) {
    if (spec === undefined || spec.trim() === "") return []
    const seen = new Set()
    return spec
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
            const match = /^([a-z][a-z0-9_]*)\s*:\s*([a-z]+)\s*(\?)?\s*(?:=\s*(\S+))?$/.exec(part)
            if (match === null) {
                throw new ScaffoldError(`Column "${part}" is not valid. Expected ${COLUMN_EXAMPLE}.`, 2)
            }
            const [, name, rawType, optional, rawDefault] = match
            const type = TYPE_ALIASES[rawType] ?? rawType
            if (!(type in TYPES)) {
                throw new ScaffoldError(`Column "${name}" has unknown type "${rawType}". Expected ${COLUMN_EXAMPLE}.`, 2)
            }
            if (AUTO_COLUMNS.has(name)) {
                throw new ScaffoldError(`Column "${name}" is added to every table already; leave it out.`, 2)
            }
            if (seen.has(name)) {
                throw new ScaffoldError(`Column "${name}" is listed twice.`, 2)
            }
            seen.add(name)
            return { name, type, nullable: optional === "?", defaultValue: parseDefault(name, type, rawDefault) }
        })
}

function parseDefault(name, type, raw) {
    if (raw === undefined) return undefined
    const kind = TYPES[type].defaults
    if (kind === "integer" && /^-?\d+$/.test(raw)) return { sql: raw, ts: `.default(${raw})` }
    if (kind === "boolean" && (raw === "true" || raw === "false")) return { sql: raw, ts: `.default(${raw})` }
    if (kind === "now" && raw === "now") return { sql: "now()", ts: ".defaultNow()" }
    throw new ScaffoldError(
        `Column "${name}" (${type}) cannot default to "${raw}". Defaults: a whole number for integer/bigint, ` +
            "true/false for boolean, now for timestamptz; set other values in code.",
        2,
    )
}

/** "repo,day" -> ["repo", "day"], each a declared column. */
function parseColumnList(list, columns, flag) {
    const names = list
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean)
    if (names.length === 0) {
        throw new ScaffoldError(`${flag} needs column names, for example ${flag} repo,day.`, 2)
    }
    for (const name of names) {
        if (!columns.some((column) => column.name === name)) {
            throw new ScaffoldError(`${flag} ${list}: "${name}" is not one of this table's --columns.`, 2)
        }
    }
    return names
}

/** The registered table names and prefixes in TablePrefix.ts. */
function registeredPrefixes(source) {
    const start = source.indexOf("export const tablePrefixByName = {")
    const end = source.indexOf("} as const", start)
    if (start < 0 || end < 0) {
        throw new ScaffoldError(`${PATHS.tablePrefix} has no \`tablePrefixByName = { ... } as const\`; edit it by hand.`)
    }
    const entries = new Map()
    for (const match of source.slice(start, end).matchAll(/^\s*([a-z][a-z0-9_]*)\s*:\s*"([a-z0-9]+)"/gm)) {
        entries.set(match[1], match[2])
    }
    return { entries, end }
}

/** A short unused prefix: four letters from the name ("traffic_days" -> "tday", "notes" -> "note"), varied until unique. */
function derivePrefix(table, used) {
    const words = table.split("_").filter(Boolean)
    const letters = words.join("")
    const last = words[words.length - 1]
    const lead = words
        .slice(0, -1)
        .map((word) => word[0])
        .join("")
    const candidates = []
    for (const length of [4, 3, 5, 6]) {
        if (words.length > 1) candidates.push((lead + last).slice(0, length))
        candidates.push(letters.slice(0, length))
    }
    for (const candidate of candidates) {
        if (/^[a-z][a-z0-9]{1,7}$/.test(candidate) && !used.has(candidate)) return candidate
    }
    for (let n = 2; n < 100; n++) {
        const candidate = `${letters.slice(0, 4)}${n}`
        if (!used.has(candidate)) return candidate
    }
    throw new ScaffoldError(`Could not pick an unused id prefix for ${table}; pass --prefix.`, 2)
}

function identifier(name, what) {
    if (name.length > 63) {
        throw new ScaffoldError(`${what} "${name}" is longer than Postgres's 63 characters; use shorter names.`, 2)
    }
    return name
}

export function addTable(project, name, options) {
    const table = requireMatch(name, /^[a-z][a-z0-9_]*$/, "Table name", "snake_case, for example traffic_days")
    identifier(table, "Table name")
    const columns = parseColumns(options.columns)
    const uniques = (options.unique ?? []).map((list) => parseColumnList(list, columns, "--unique"))
    const indexes = (options.index ?? []).map((list) => parseColumnList(list, columns, "--index"))
    const domain = requireDomain(options.domain ?? pascal(table))
    const entity = options.entity === undefined ? entityOfTable(table) : requireDomain(options.entity)
    const tableVar = `${camel(table)}Table`
    const dataFile = `${PATHS.data}/${domain}/${entity}.ts`
    const databaseFile = `${PATHS.data}/${domain}Database.ts`

    const prefixSource = project.readRequired(PATHS.tablePrefix, "the table's row-id prefix cannot be registered")
    const { entries } = registeredPrefixes(prefixSource)
    const migrationsDir = project.abs(PATHS.migrations)
    const files = migrationFiles(migrationsDir)
    const creates = new RegExp(`create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?"?${escapeRegExp(table)}"?\\s*\\(`, "i")
    const existingMigration = files.find((file) => creates.test(project.read(`${PATHS.migrations}/${file}`)))

    if ((entries.has(table) || existingMigration !== undefined) && !project.exists(dataFile)) {
        const where = existingMigration !== undefined ? `${PATHS.migrations}/${existingMigration}` : PATHS.tablePrefix
        throw new ScaffoldError(
            `Table ${table} already exists (${where}). To change it, add a migration: ` +
                `spaceboy add migration alter_${table}, then update its Drizzle mirror under ${PATHS.data}/.`,
        )
    }
    if (project.exists(dataFile) && options.columns !== undefined && existingMigration !== undefined) {
        project.note(
            `${table} exists already, so --columns changed nothing. To change the table, add a migration ` +
                `(spaceboy add migration alter_${table}) and edit ${dataFile} to match.`,
        )
    }

    // 1. The Drizzle mirror first: a re-run after an interrupted one finds it and fills in the rest.
    const imports = new Set(columns.map((column) => TYPES[column.type].imp))
    if (indexes.length > 0) imports.add("index")
    if (uniques.length > 0) imports.add("unique")
    const constraintNames = []
    const extras = [
        ...uniques.map((cols) => {
            const constraint = identifier(`${table}_${cols.join("_")}_unique`, "Constraint name")
            constraintNames.push(constraint)
            return `unique("${constraint}").on(${cols.map((col) => `table.${camel(col)}`).join(", ")})`
        }),
        ...indexes.map((cols) => {
            const indexName = identifier(`${table}_${cols.join("_")}_idx`, "Index name")
            return `index("${indexName}").on(${cols.map((col) => `table.${camel(col)}`).join(", ")})`
        }),
    ]
    const migrationName = existingMigration ?? nextMigrationName(files, `create_${table}`)
    project.create(
        dataFile,
        renderTemplate("table.ts.template", {
            imports: [...imports].sort().join(", "),
            table,
            tableVar,
            entity,
            migration: migrationName,
            columns:
                columns.length === 0
                    ? "{}"
                    : "{\n" +
                      columns
                          .map(
                              (column) =>
                                  `        ${camel(column.name)}: ${TYPES[column.type].builder(column.name)}` +
                                  `${column.nullable ? "" : ".notNull()"}${column.defaultValue?.ts ?? ""},`,
                          )
                          .join("\n") +
                      "\n    }",
            extraConfig: extras.length === 0 ? "" : `\n    (table) => [${extras.join(", ")}],`,
        }).replace(/^import \{  \} from "drizzle-orm\/pg-core"\n/m, ""),
    )

    // 2. The domain's database module: one per domain, listing its tables.
    const tableImport = `./${domain}/${entity}.js`
    if (!project.exists(databaseFile)) {
        project.create(
            databaseFile,
            renderTemplate("database.ts.template", { domain, dbVar: `${camel(domain)}Db`, tableVar, tableImport }),
        )
    } else {
        let source = project.read(databaseFile)
        if (!new RegExp(`\\b${tableVar}\\b`).test(source)) {
            const marker = /createDomainDatabase\(\{\s*\n/.exec(source)
            if (marker === null) {
                throw new ScaffoldError(
                    `${databaseFile} has no \`createDomainDatabase({\`; add ${tableVar} to its tables by hand.`,
                )
            }
            const at = marker.index + marker[0].length
            source = source.slice(0, at) + `    ${tableVar},\n` + source.slice(at)
            source = addImport(source, tableVar, tableImport)
            project.update(databaseFile, source)
        } else {
            project.unchanged(databaseFile)
        }
    }

    // 3. The SQL, the source of truth.
    const migrationPath = `${PATHS.migrations}/${migrationName}`
    if (existingMigration === undefined) {
        const lines = [
            "    id text PRIMARY KEY",
            "    row_created_at timestamptz NOT NULL DEFAULT now()",
            "    row_updated_at timestamptz NOT NULL DEFAULT now()",
            ...columns.map(
                (column) =>
                    `    ${column.name} ${TYPES[column.type].sql}${column.nullable ? "" : " NOT NULL"}` +
                    (column.defaultValue === undefined ? "" : ` DEFAULT ${column.defaultValue.sql}`),
            ),
            ...uniques.map((cols, i) => `    CONSTRAINT ${constraintNames[i]} UNIQUE (${cols.join(", ")})`),
        ]
        const indexSql = indexes
            .map((cols) => `\nCREATE INDEX ${table}_${cols.join("_")}_idx ON ${table} (${cols.join(", ")});\n`)
            .join("")
        project.create(
            migrationPath,
            renderTemplate("table.sql.template", {
                table,
                dataFile: dataFile.replace("firebase/functions/", ""),
                body: lines.join(",\n"),
                indexes: indexSql,
            }),
        )
    } else {
        project.unchanged(migrationPath)
    }

    // 3b. Live (--live): the statement-level trigger and the table topic (docs/live.md "Tables").
    const liveKey = options.live === true ? camel(table) : undefined
    if (liveKey !== undefined) {
        addLiveTable(project, { table, tableVar, liveKey, dataImport: `../../Data/${domain}/${entity}.js`, migrationPath })
    }

    // 4. The row-id prefix (ids look like "<prefix>_<uuid>"); baseTable() does not compile without it.
    let prefix = entries.get(table)
    if (prefix === undefined) {
        const used = new Set(entries.values())
        if (options.prefix !== undefined) {
            requireMatch(options.prefix, /^[a-z][a-z0-9]{1,7}$/, "Prefix", "2-8 lowercase letters or digits, for example tday")
            if (used.has(options.prefix)) {
                throw new ScaffoldError(`Prefix "${options.prefix}" is taken in ${PATHS.tablePrefix}; pick another.`, 2)
            }
            prefix = options.prefix
        } else {
            prefix = derivePrefix(table, used)
        }
        const { end } = registeredPrefixes(prefixSource)
        const group = prefixSource.lastIndexOf(`\n    // ${domain}\n`, end)
        let updated
        if (group >= 0 && group > prefixSource.indexOf("export const tablePrefixByName")) {
            // The domain has a group already: add the table at its end.
            const blank = prefixSource.indexOf("\n\n", group + 1)
            const at = blank >= 0 && blank < end ? blank + 1 : end
            updated = prefixSource.slice(0, at) + `    ${table}: "${prefix}",\n` + prefixSource.slice(at)
        } else {
            const before = prefixSource.slice(0, end).replace(/\n*$/, "\n")
            updated = before + `\n    // ${domain}\n    ${table}: "${prefix}",\n` + prefixSource.slice(end)
        }
        project.update(PATHS.tablePrefix, updated)
    } else {
        project.unchanged(PATHS.tablePrefix)
    }

    return {
        summary: { table, prefix, tableVar, entity, domain, database: `${camel(domain)}Db`, migration: migrationName },
        next: [
            "npm run check",
            `npm run migrate   (local database; deploys apply ${migrationName} themselves)`,
            "spaceboy push",
        ],
        usage:
            `Insert rows with ${tableVar} on ${camel(domain)}Db from ${databaseFile.replace("firebase/functions/src/", "src/")}, ` +
            `ids from newRowIdForTable(${tableVar}) (src/Data/BaseTable.ts).` +
            (liveKey === undefined ? "" : `\n${liveQueryHint(table, liveKey)}`),
    }
}

/** The three live.query lines `add table --live` and `add endpoint` print (docs/live.md "Tables"). */
export function liveQueryHint(table, liveKey) {
    const row = pascal(entityOfTable(table))
    return [
        `Live: every committed write to ${table} signals followers; pages refetch your GET route (never poll):`,
        `  web:     live.query<${row}>(\`/api/${table}/\${id}\`, { on: "${liveKey}", ids: [id] }).subscribe(set${row})`,
        `  iOS:     for try await row in live.query(${row}.self, "/api/${table}/\\(id)", on: "${liveKey}", ids: [id]) { ... }`,
        `  Android: live.query<${row}>("/api/${table}/$id", on = "${liveKey}", ids = listOf(id)).collect { ... }`,
        `  A list: live.query("/api/${table}", { on: "${liveKey}" }) (no ids).`,
    ].join("\n")
}

const LIVE_TOPICS = "firebase/functions/src/Services/Live/LiveTopics.ts"

/** The migration's kernel_live_enable call and the registry entry `<key>: liveTopic.table(<tableVar>)`. */
function addLiveTable(project, { table, tableVar, liveKey, dataImport, migrationPath }) {
    const enable = `SELECT kernel_live_enable('${table}');`
    const migrationsDir = PATHS.migrations
    const enabled = migrationFiles(project.abs(migrationsDir)).some((file) =>
        project.read(`${migrationsDir}/${file}`).includes(enable),
    )
    if (!enabled) {
        if (project.files.some((file) => file.path === migrationPath && file.change === "created")) {
            project.update(
                migrationPath,
                `${project.read(migrationPath).replace(/\n*$/, "\n")}\n` +
                    `-- Live: one pg_notify per statement, published to followers at commit (spaceboy api live tables).\n${enable}\n`,
            )
        } else {
            const name = nextMigrationName(migrationFiles(project.abs(migrationsDir)), `live_${table}`)
            project.create(
                `${migrationsDir}/${name}`,
                `-- Live: one pg_notify per statement on ${table}, published to followers at commit (spaceboy api live tables).\n` +
                    `-- Never edit this file after it ships: add a new migration instead.\n\n${enable}\n`,
            )
        }
    }
    let source = project.readRequired(LIVE_TOPICS, "the live table topic cannot be declared")
    if (new RegExp(`\\bliveTopic\\.table\\(${tableVar}\\)`).test(source)) {
        project.unchanged(LIVE_TOPICS)
        return
    }
    const registry = /^export const liveTopics: LiveTopicRegistry = \{(\s*\})?/m.exec(source)
    if (registry === null) {
        throw new ScaffoldError(
            `${LIVE_TOPICS} has no \`export const liveTopics: LiveTopicRegistry = {\`; add ${liveKey}: liveTopic.table(${tableVar}) by hand.`,
        )
    }
    const entry = `    ${liveKey}: liveTopic.table(${tableVar}),\n`
    const at = registry.index + "export const liveTopics: LiveTopicRegistry = {".length
    source =
        registry[1] !== undefined
            ? `${source.slice(0, at)}\n${entry}}${source.slice(registry.index + registry[0].length)}`
            : `${source.slice(0, at)}\n${entry}${source.slice(at).replace(/^\n/, "")}`
    const rules = /import \{([^}]*)\} from "\.\/LiveTopicRules\.js"/.exec(source)
    if (rules !== null && !/\bliveTopic\b/.test(rules[1])) {
        const names = [...rules[1].split(",").map((name) => name.trim()).filter(Boolean), "liveTopic"].sort((a, b) => a.localeCompare(b))
        source = source.replace(rules[0], `import { ${names.join(", ")} } from "./LiveTopicRules.js"`)
    } else if (rules === null) {
        source = addImport(source, "liveTopic", "./LiveTopicRules.js")
    }
    source = addImport(source, tableVar, dataImport)
    project.update(LIVE_TOPICS, source)
}
