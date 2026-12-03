/**
 * Guard: no `zod/v3` imports in src/ — OPS-M-10 §3.2
 *
 * zod 4 still ships its old v3 engine at `zod/v3`. Importing it compiles with almost no
 * changes and turns `npm audit` + Dependabot green (they only check the package version),
 * but it keeps the vulnerable engine: an uncapped/oversized array still builds one issue
 * per bad element (GHSA-mrhx-c7xc-m3w5). This test makes that false fix fail CI.
 *
 * NF-UNIT-ZOD4-01
 */

import { describe, it, expect } from "vitest"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../src")

// Matches `from "zod/v3"`, `import("zod/v3")`, `require('zod/v3/...')`, side-effect
// `import "zod/v3"` — any string literal module specifier starting with zod/v3.
const ZOD_V3_SPECIFIER = /["'`]zod\/v3(?:\/[^"'`]*)?["'`]/

function listSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue
      out.push(...listSourceFiles(full))
    } else if (/\.(?:[cm]?[jt]sx?)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

describe("OPS-M-10: zod/v3 is forbidden", () => {
  it("NF-UNIT-ZOD4-01: no file under src/ imports zod/v3", () => {
    const files = listSourceFiles(SRC_DIR)
    // Sanity: make sure we actually scanned the tree (a wrong path would pass vacuously).
    expect(files.length).toBeGreaterThan(50)

    const offenders = files
      .filter((f) => ZOD_V3_SPECIFIER.test(readFileSync(f, "utf8")))
      .map((f) => path.relative(SRC_DIR, f))

    expect(offenders, `zod/v3 imported in: ${offenders.join(", ")}`).toEqual([])
  })

  it("NF-UNIT-ZOD4-02: the guard pattern detects the forbidden specifiers", () => {
    expect(ZOD_V3_SPECIFIER.test(`import { z } from "zod/v3"`)).toBe(true)
    expect(ZOD_V3_SPECIFIER.test(`import { z } from 'zod/v3'`)).toBe(true)
    expect(ZOD_V3_SPECIFIER.test(`import type { ZodType } from "zod/v3/types"`)).toBe(true)
    expect(ZOD_V3_SPECIFIER.test(`const z = await import("zod/v3")`)).toBe(true)
    expect(ZOD_V3_SPECIFIER.test(`import { z } from "zod"`)).toBe(false)
    expect(ZOD_V3_SPECIFIER.test(`import { z } from "zod/v4"`)).toBe(false)
  })
})
