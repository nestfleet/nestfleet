/**
 * Unit tests: REAL src/shared/config.ts under zod 4 — OPS-M-10 §3.1
 *
 * tests/unit/shared/config.test.ts exercises a hand-copied schema, so it cannot catch a
 * regression in the real file. These tests import the actual module with a controlled env.
 *
 * zod 4 no longer runs a `.default()` value through `.transform()`: the old
 * `z.string().transform(v => v === "true").default("false")` returned the STRING "false"
 * (truthy!) when TELEMETRY_ENABLED was unset. The fix is `boolEnv.default(false)`.
 *
 * NF-UNIT-CFG-08 through NF-UNIT-CFG-12
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

// Obviously fake values — config.ts parses process.env at import time and throws if
// JWT_SECRET is missing/short or DATABASE_URL is not a URL.
const FAKE_DATABASE_URL = "postgres://test:test@127.0.0.1:5999/test"
const FAKE_JWT_SECRET   = "test-only-not-a-real-secret-0123456789ab" // 40 chars

async function loadConfig() {
  vi.resetModules()
  const mod = await import("../../../src/shared/config.js")
  return mod.config
}

describe("OPS-M-10: real config.ts — TELEMETRY_ENABLED under zod 4", () => {
  beforeEach(() => {
    vi.stubEnv("DATABASE_URL", FAKE_DATABASE_URL)
    vi.stubEnv("JWT_SECRET", FAKE_JWT_SECRET)
    // Neutralise anything the developer's shell may export. parseConfig() drops
    // empty-string values, so "" behaves exactly like "unset".
    vi.stubEnv("TELEMETRY_ENABLED", "")
    vi.stubEnv("NODE_ENV", "test")
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it("NF-UNIT-CFG-08: unset → boolean false (not the string \"false\")", async () => {
    const cfg = await loadConfig()
    expect(cfg.TELEMETRY_ENABLED).toBe(false)
    expect(typeof cfg.TELEMETRY_ENABLED).toBe("boolean")
  })

  it("NF-UNIT-CFG-09: \"true\" → true", async () => {
    vi.stubEnv("TELEMETRY_ENABLED", "true")
    const cfg = await loadConfig()
    expect(cfg.TELEMETRY_ENABLED).toBe(true)
  })

  it("NF-UNIT-CFG-10: \"false\" → false", async () => {
    vi.stubEnv("TELEMETRY_ENABLED", "false")
    const cfg = await loadConfig()
    expect(cfg.TELEMETRY_ENABLED).toBe(false)
  })

  it.each(["TRUE", "1", "yes"])(
    "NF-UNIT-CFG-11: %j → false (only the exact string \"true\" is true)",
    async (value) => {
      vi.stubEnv("TELEMETRY_ENABLED", value)
      const cfg = await loadConfig()
      expect(cfg.TELEMETRY_ENABLED).toBe(false)
    },
  )

  it("NF-UNIT-CFG-12: synthetic required vars are what the real module parsed", async () => {
    // Guards against the test silently running on the vitest.config.ts defaults.
    const cfg = await loadConfig()
    expect(cfg.DATABASE_URL).toBe(FAKE_DATABASE_URL)
    expect(cfg.JWT_SECRET).toBe(FAKE_JWT_SECRET)
  })
})
