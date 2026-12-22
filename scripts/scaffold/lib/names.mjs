// Name helpers shared by the scaffold generators (scripts/scaffold/add.mjs).

import { ScaffoldError } from "./project.mjs"

/** "traffic_days", "fetch-traffic" -> "TrafficDays", "FetchTraffic". */
export function pascal(name) {
    return name
        .split(/[-_\s]+/)
        .filter(Boolean)
        .map((word) => word[0].toUpperCase() + word.slice(1))
        .join("")
}

/** "traffic_days" -> "trafficDays". */
export function camel(name) {
    const value = pascal(name)
    return value[0].toLowerCase() + value.slice(1)
}

/** "days" -> "day", "entries" -> "entry", "boxes" -> "box"; "status" stays. */
export function singular(word) {
    if (/ies$/.test(word)) return word.slice(0, -3) + "y"
    if (/(ss|us|is)$/.test(word)) return word
    if (/(x|ch|sh|ses|zes)$/.test(word.slice(0, -2)) && word.endsWith("es")) return word.slice(0, -2)
    if (word.endsWith("s") && word.length > 1) return word.slice(0, -1)
    return word
}

/** The entity name for a table: "traffic_days" -> "TrafficDay". */
export function entityOfTable(table) {
    const parts = table.split("_")
    parts[parts.length - 1] = singular(parts[parts.length - 1])
    return pascal(parts.join("_"))
}

export function requireMatch(value, pattern, what, example) {
    if (typeof value !== "string" || !pattern.test(value)) {
        throw new ScaffoldError(`${what} "${value ?? ""}" is not valid. Expected ${example}.`, 2)
    }
    return value
}

/** A PascalCase domain name ("Traffic"), as used for src/Data/<Domain> and src/Services/<Domain>. */
export function requireDomain(value) {
    return requireMatch(value, /^[A-Z][A-Za-z0-9]*$/, "Domain", "PascalCase letters and digits, for example Traffic")
}
