import { getTableName, type Table } from "drizzle-orm"
import { Actor, Principal } from "../../Utils/Principal.js"

/**
 * Live topic rules (docs/live.md). A live topic is something open pages can
 * follow: when it changes, the app publishes after its write commits, and
 * the platform's live relay tells every page following it. Each topic
 * declares who may follow it with the same seven rules as the GraphQL gate
 * (docs/authorization.md), and the kernel enforces them when it mints a
 * ticket (liveTicket):
 *
 * | Rule                     | Who may follow                          | Topic per        | Rows on publishQuery                   |
 * | ------------------------ | --------------------------------------- | ---------------- | -------------------------------------- |
 * | publicField(reason)      | any session, guests included            | app              | app-wide, argument-free, run as nobody |
 * | workspaceShared(reason)  | signed-in callers (APP-WIDE data only)  | app              | app-wide, argument-free, run as nobody |
 * | ownData()                | that user                               | user             | publisher is that user, no operator fields |
 * | accountData()            | the account's people (the team)         | account          | never: "changed" only                  |
 * | memberOnly(note, check)  | callers the named check admits          | resource id      | never ({ data: true }: publishData)    |
 * | stateless()              | signed-in callers                       | app              | never: a signal                        |
 * | operatorOnly()           | the app's operators                     | app              | never: "changed" only                  |
 *
 * Team and member topics never carry rows (a member topic declared
 * `{ data: true }` carries only what liveService.publishData sends): someone removed from a team may
 * keep a stream open for a few minutes, so those topics only say "changed"
 * and the page refetches through the GraphQL gate, which checks membership
 * again. Guests (anonymous sessions) follow only topics declared with
 * `{ guests: true }`.
 *
 * Topic names are built here, on the server, from the verified principal
 * and the declared key, never from a name a client sends: `<key>:app`,
 * `<key>:u:<userId>`, `<key>:a:<accountId>`, `<key>:r:<resourceId>`, or
 * `<key>:op:<hash of OPERATOR_EMAILS>` for operator topics (and
 * workspaceShared ones while WORKSPACE_SHARED_ACCESS=operators), so a change
 * of operators or access mode leaves old streams receiving nothing.
 * Keys cannot contain ":" and ids cannot either, so one name never means two
 * things.
 */
export type LiveTopicKind =
    | "publicField"
    | "workspaceShared"
    | "ownData"
    | "accountData"
    | "memberOnly"
    | "stateless"
    | "operatorOnly"
    | "table"

/** What a memberOnly check gets: the resource the page asked to follow, and who asks. */
export interface LiveMemberCheckRequest {
    resourceId: string
    principal: Principal
    actor: Actor
}

/**
 * A memberOnly topic's check: the same service method that guards the
 * resource's GraphQL fields (for example `projectService.getProjectForActor`).
 * Return exactly `true` to admit; anything else (false, undefined, null, a
 * throw) refuses, so a lookup that returns undefined for "not a member" is safe.
 */
export type LiveMemberCheck = (request: LiveMemberCheckRequest) => Promise<unknown>

export interface LiveTopicRule {
    kind: LiveTopicKind
    /** Whether an anonymous (guest) session may follow it. */
    guests: boolean
    /** Why the rule is right: the reason, or the service check that enforces it. */
    note: string
    /** memberOnly only: the check liveTicket runs for each resource id. */
    check?: LiveMemberCheck
    /**
     * memberOnly only: `liveService.publishData` may send data on it (a game
     * match, a shared cursor board). Followers admitted by the check get the
     * data as sent, and someone the check would now refuse may keep an open
     * stream until its forced reconnect, so declare it only for data every
     * past member may see.
     */
    data?: boolean
    /**
     * table only: the SQL table whose writes publish this topic (the
     * statement-level trigger `kernel_live_enable` installs). Followed with
     * `live.query(path, { on: key, ids })`, never through liveTicket: the
     * app's own GET route admits followers (LiveQueryTicket.ts).
     */
    table?: string
    /**
     * table only: the GET routes that may follow it, as path prefixes
     * (`/api/rides` admits `/api/rides` and `/api/rides/...`). A follow's
     * path outside them is refused before any GET, so an unrelated 2xx
     * route (`/api/health`) cannot admit the table. Default `/api/<table>`.
     */
    paths?: string[]
}

/** Declared topics by key (Services/Live/LiveTopics.ts). */
export type LiveTopicRegistry = Record<string, LiveTopicRule>

interface GuestOption {
    guests?: boolean
}

interface MemberOption extends GuestOption {
    /** Allow `liveService.publishData` on this topic (see LiveTopicRule.data). */
    data?: boolean
}

/** The constructors, named like the GraphQL rules they mirror. */
export const liveTopic = {
    /** Anyone on the internet (any session, guests included). Only for data that is safe for everyone. */
    publicField(reason: string): LiveTopicRule {
        return { kind: "publicField", guests: true, note: reason }
    },
    /**
     * APP-WIDE: every signed-in user of the app. Never a person's or a team's
     * data (that is ownData / accountData). Operators only while
     * WORKSPACE_SHARED_ACCESS=operators, like the GraphQL rule.
     */
    workspaceShared(reason: string, options?: GuestOption): LiveTopicRule {
        return { kind: "workspaceShared", guests: options?.guests ?? false, note: reason }
    },
    /** One topic per user; only that user follows it. */
    ownData(options?: GuestOption): LiveTopicRule {
        return {
            kind: "ownData",
            guests: options?.guests ?? false,
            note: "Per user, from context.principal.userId.",
        }
    },
    /** One topic per account (the team); its people follow it. "changed" only. */
    accountData(options?: GuestOption): LiveTopicRule {
        return {
            kind: "accountData",
            guests: options?.guests ?? false,
            note: "Per account, from context.principal.accountId.",
        }
    },
    /**
     * One topic per resource id; `check` decides who may follow it. "changed"
     * only, unless declared `{ data: true }` for `liveService.publishData`.
     */
    memberOnly(note: string, check: LiveMemberCheck, options?: MemberOption): LiveTopicRule {
        return {
            kind: "memberOnly",
            guests: options?.guests ?? false,
            note,
            check,
            ...(options?.data === true ? { data: true } : {}),
        }
    },
    /** A signal with no data for every signed-in caller. */
    stateless(options?: GuestOption): LiveTopicRule {
        return { kind: "stateless", guests: options?.guests ?? false, note: "Carries no data." }
    },
    /** The app's operators (OPERATOR_EMAILS). "changed" only. */
    operatorOnly(): LiveTopicRule {
        return { kind: "operatorOnly", guests: false, note: "Operators only." }
    },
    /**
     * A table's rows: every committed write to it signals `<key>:r:<id>` for
     * each row (up to 20 per statement) and `<key>:t` for lists, with no
     * data and no publish call. Pages follow it with
     * `live.query("/api/...", { on: key, ids })`, and the app's own GET route
     * is the only read and the only authorisation: admission needs that GET
     * to answer 2xx (and contain each id). Its migration needs
     * `SELECT kernel_live_enable('<table>');` (`spaceboy add table --live`
     * writes both).
     */
    table(table: Table | string, options?: { paths?: string[] }): LiveTopicRule {
        const name = typeof table === "string" ? table : getTableName(table)
        return {
            kind: "table",
            guests: true,
            note: `Rows of ${name}: admitted by the app's own GET route.`,
            table: name,
            paths: options?.paths ?? [`/api/${name}`],
        }
    },
}

/** Topic keys: a lowercase letter, then letters, digits or "-" (at most 48). Never ":". */
export const LIVE_TOPIC_KEY_PATTERN = /^[a-z][A-Za-z0-9-]{0,47}$/
/** Ids inside topic names: letters, digits, "_" and "-" (kernel ids and UUIDs). Never ":". */
export const LIVE_TOPIC_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/

/** Kinds whose topic is one per app (no id in the name). */
export function isAppWideKind(kind: LiveTopicKind): boolean {
    return (
        kind === "publicField" ||
        kind === "workspaceShared" ||
        kind === "stateless" ||
        kind === "operatorOnly"
    )
}

/** Problems with a registry (empty when it is well-formed); the registry test fails on any. */
export function liveRegistryProblems(registry: LiveTopicRegistry): string[] {
    const problems: string[] = []
    for (const [key, rule] of Object.entries(registry)) {
        if (!LIVE_TOPIC_KEY_PATTERN.test(key)) {
            problems.push(`${key}: keys are a lowercase letter, then letters, digits or "-" (at most 48)`)
        }
        if (rule.note.trim() === "") {
            problems.push(`${key}: the rule needs a note`)
        }
        if ((rule.kind === "memberOnly") !== (typeof rule.check === "function")) {
            problems.push(`${key}: memberOnly topics, and only they, name a check`)
        }
        if (rule.data === true && rule.kind !== "memberOnly") {
            problems.push(`${key}: only memberOnly topics declare data (publicField topics always take it)`)
        }
        if ((rule.kind === "table") !== (typeof rule.table === "string" && rule.table !== "")) {
            problems.push(`${key}: table topics, and only they, name their table`)
        }
        if (rule.kind === "table" && !(rule.paths ?? []).every((path) => /^\/[^?#\s]*[^/?#\s]$/.test(path))) {
            problems.push(
                `${key}: table paths are route prefixes like "/api/rides" (no query, no trailing slash)`,
            )
        }
        if (rule.kind === "operatorOnly" && rule.guests) {
            problems.push(`${key}: guests never follow operator topics`)
        }
    }
    return problems
}
