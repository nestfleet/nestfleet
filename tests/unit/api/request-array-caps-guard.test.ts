/**
 * Guard: request-facing arrays must declare a length cap — OPS-M-10
 *
 * zod 4.6.6+ fixes GHSA-mrhx-c7xc-m3w5 (one issue allocated per invalid array
 * element) ONLY for arrays with a leading size check: `.max()` / `.length()`
 * makes zod reject an oversized array before validating its elements. An
 * uncapped `z.array(...)` parsed from a request is still a memory-DoS vector.
 *
 * This scans request-facing code and fails if a `z.array(` line has no
 * `.max(` / `.length(` on the same line. Internal schemas (DB rows, agent
 * output) are out of scope and live elsewhere.
 *
 * NF-UNIT-ZOD4-40, NF-UNIT-ZOD4-41
 */

import { describe, it, expect } from "vitest"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"

const ROOT = resolve(__dirname, "../../..")
const REQUEST_FACING_DIRS = ["src/api", "src/email", "src/fleet/api"]

function listTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full))
    else if (name.endsWith(".ts")) out.push(full)
  }
  return out
}

/** Returns "file:line  code" for every uncapped z.array( on a line. */
export function findUncappedArrays(source: string, file: string): string[] {
  const hits: string[] = []
  source.split("\n").forEach((line, i) => {
    if (/^\s*(\/\/|\*)/.test(line)) return // comments
    if (/z\.array\(/.test(line) && !/\.(max|length)\(/.test(line)) {
      hits.push(`${file}:${i + 1}  ${line.trim()}`)
    }
  })
  return hits
}

describe("Request-facing arrays are capped (OPS-M-10)", () => {
  it("NF-UNIT-ZOD4-40: every z.array( in src/api, src/email, src/fleet/api has .max()/.length()", () => {
    const files = REQUEST_FACING_DIRS.flatMap((d) => listTsFiles(join(ROOT, d)))
    expect(files.length).toBeGreaterThan(20) // sanity: the scan actually found the code
    const hits = files.flatMap((f) => findUncappedArrays(readFileSync(f, "utf8"), relative(ROOT, f)))
    expect(hits, `Uncapped request arrays (add .max(n) directly after z.array(...)):\n${hits.join("\n")}`).toEqual([])
  })

  it("NF-UNIT-ZOD4-41: the detector flags uncapped arrays and ignores capped ones and comments", () => {
    const sample = [
      "  a: z.array(z.string()),",
      "  b: z.array(z.string()).max(10),",
      "  c: z.array(z.string()).min(1).max(20).optional(),",
      "  d: z.array(z.string()).length(3),",
      "  // e: z.array(z.string()),",
    ].join("\n")
    expect(findUncappedArrays(sample, "x.ts")).toEqual(["x.ts:1  a: z.array(z.string()),"])
  })
})
