/**
 * Unit tests: request body validation on the Roles Studio write routes (src/api/v1/roles.ts)
 *
 * Before: the six write handlers cast `c.req.json<…>()` and used the fields unchecked.
 *   - malformed / null / incomplete bodies crashed the handler → 500
 *   - PUT …/permissions with `"permissions": "cases:read"` (string, not array) spread the string
 *     into characters and REPLACED the role's permissions with "c","a","s",… → 200 OK
 *   - unknown permission ids were stored silently
 * After: every body is parsed with a Zod schema; failures → 400 { error: "VALIDATION" }, and the
 * repository is never called. The exact bodies the console sends (console/src/lib/api.ts) still pass.
 *
 * Runs through the real Hono app (auth, RBAC, tier gate, handler) with repositories mocked.
 *
 * NF-UNIT-ROLES-01 through NF-UNIT-ROLES-14
 */

import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest"

vi.mock("../../../src/shared/config.js", () => ({
  config: {
    JWT_SECRET:            "test-secret-32-chars-minimum-ok!",
    SECRET_ENCRYPTION_KEY: "a".repeat(64),
    DATABASE_URL:          "postgres://localhost/nestfleet_test",
    LLM_PROVIDER:          "anthropic",
    LLM_API_KEY:           "sk-ant-test",
    NODE_ENV:              "test",
    PORT:                  3001,
    BCRYPT_ROUNDS:         4,
    REGISTRATION_ENABLED:  false,
    BILLING_ENABLED:       false,
    PROVISIONING_ENABLED:  false,
    NESTFLEET_CLOUD_URL:   "https://cloud.nestfleet.dev",
  },
}))
vi.mock("../../../src/shared/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))
vi.mock("../../../src/infra/db/client.js", () => ({
  db: {}, setDb: vi.fn(), closeDb: vi.fn(), pingDb: vi.fn().mockResolvedValue(true),
  getDb: vi.fn().mockReturnValue({}),
}))
vi.mock("../../../src/infra/db/migrate.js", () => ({ runMigrations: vi.fn() }))
vi.mock("../../../src/infra/queue/boss.js", () => ({
  getBoss:  vi.fn().mockResolvedValue({ send: vi.fn() }),
  initBoss: vi.fn(),
}))
// null license = dev mode = scale tier (same as tests/integration/rbac-studio-api.test.ts)
vi.mock("../../../src/license/validator.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/license/validator.js")>()),
  getLicenseTier: vi.fn().mockReturnValue(null),
}))
vi.mock("../../../src/infra/db/repositories/roles-studio.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/infra/db/repositories/roles-studio.js")>()),
  createCustomRole:             vi.fn(async (i: { name: string; key: string }) => ({ role_id: "cr_1", name: i.name, key: i.key })),
  setRolePermissions:           vi.fn(async () => undefined),
  getRolePermissionOverrides:   vi.fn(async () => []),
  getUsersForRole:              vi.fn(async () => []),
  updateCustomRole:             vi.fn(async (_id: string, _p: string, u: { name?: string }) => ({ role_id: "cr_1", name: u.name ?? "Role" })),
  upsertUserPermissionOverride: vi.fn(async () => undefined),
  createSsoGroupMapping:        vi.fn(async (_p: string, g: string, r: string) => ({ id: 1, product_id: "p1", group_name: g, role_id: r })),
}))
vi.mock("../../../src/infra/db/repositories/audit-events.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/infra/db/repositories/audit-events.js")>()),
  createAuditEvent: vi.fn(async () => ({})),
}))

import { signJwt } from "../../../src/auth/jwt.js"
import * as repo from "../../../src/infra/db/repositories/roles-studio.js"

const BASE = "/api/v1/products/p1/roles"
const auth = () => `Bearer ${signJwt({ sub: "u_admin", email: "admin@example.com", roles: ["admin"], productIds: ["p1"] })}`

describe("Roles Studio write routes — body validation (unit)", () => {
  let app: Awaited<typeof import("../../../src/api/index.js")>["app"]

  beforeAll(async () => {
    app = (await import("../../../src/api/index.js")).app
  })
  beforeEach(() => vi.clearAllMocks())

  const send = (method: string, path: string, body: string) =>
    app.request(path, { method, body, headers: { Authorization: auth(), "Content-Type": "application/json" } })
  const json = (method: string, path: string, body: unknown) => send(method, path, JSON.stringify(body))

  const expectValidation400 = async (res: Response) => {
    expect(res.status).toBe(400)
    const body = await res.json() as { error: string }
    expect(body.error).toBe("VALIDATION")
  }

  // ── The console's exact request bodies still succeed ─────────────────────────

  it("NF-UNIT-ROLES-01: console bodies (create, clone, permissions, rename, override, SSO) all succeed", async () => {
    expect((await json("POST", BASE, { name: "DPO", key: "dpo", description: "Data Protection Officer" })).status).toBe(201)
    expect((await json("POST", BASE, { name: "Clone of Admin", key: "clone-admin", clone_from: "admin" })).status).toBe(201)
    expect((await json("PUT", `${BASE}/cr_1/permissions`, { permissions: ["cases:read", "signals:read"] })).status).toBe(200)
    expect((await json("PUT", `${BASE}/cr_1/permissions`, { permissions: [] })).status).toBe(200)
    expect((await json("PATCH", `${BASE}/cr_1`, { name: "Renamed Role" })).status).toBe(200)
    expect((await json("PATCH", `${BASE}/cr_1`, { description: "only description" })).status).toBe(200)
    expect((await json("PUT", `${BASE}/cr_1/users/u%40x.com/overrides`, { permission_id: "cases:delete", granted: false })).status).toBe(200)
    expect((await json("POST", `${BASE}/cr_1/sso-mappings`, { group_name: "okta-admins" })).status).toBe(201)
  })

  // ── Malformed / missing bodies → 400, not 500 ───────────────────────────────

  it("NF-UNIT-ROLES-02: malformed JSON → 400 on every write route", async () => {
    for (const [method, path] of [
      ["POST", BASE], ["PUT", `${BASE}/cr_1/permissions`], ["PATCH", `${BASE}/cr_1`],
      ["PUT", `${BASE}/cr_1/users/u1/overrides`], ["POST", `${BASE}/cr_1/sso-mappings`],
    ] as const) {
      const res = await send(method, path, "{not json")
      expect(res.status, `${method} ${path}`).toBe(400)
      expect(await res.json()).toEqual({ error: "VALIDATION", message: "Invalid JSON body" })
    }
  })

  it("NF-UNIT-ROLES-03: JSON null body → 400 on every write route", async () => {
    for (const [method, path] of [
      ["POST", BASE], ["PUT", `${BASE}/cr_1/permissions`], ["PATCH", `${BASE}/cr_1`],
      ["PUT", `${BASE}/cr_1/users/u1/overrides`], ["POST", `${BASE}/cr_1/sso-mappings`],
    ] as const) {
      await expectValidation400(await send(method, path, "null"))
    }
  })

  it("NF-UNIT-ROLES-04: POST create without key, or with a whitespace-only name → 400", async () => {
    await expectValidation400(await json("POST", BASE, { name: "No key" }))
    await expectValidation400(await json("POST", BASE, { name: "   ", key: "k" }))
    expect(repo.createCustomRole).not.toHaveBeenCalled()
  })

  it("NF-UNIT-ROLES-05: POST create with a non-string key → 400 (was coerced by the regex test)", async () => {
    await expectValidation400(await json("POST", BASE, { name: "Numeric", key: 123 }))
    expect(repo.createCustomRole).not.toHaveBeenCalled()
  })

  it("NF-UNIT-ROLES-06: POST create still rejects a badly formatted key with the existing message", async () => {
    const res = await json("POST", BASE, { name: "Bad", key: "Has Spaces" })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { message: string }).message).toMatch(/lowercase alphanumeric/)
  })

  // ── PUT permissions — the data-corruption case ──────────────────────────────

  it("NF-UNIT-ROLES-07: permissions as a STRING → 400 and the role is NOT overwritten", async () => {
    await expectValidation400(await json("PUT", `${BASE}/cr_1/permissions`, { permissions: "cases:read" }))
    expect(repo.setRolePermissions).not.toHaveBeenCalled()
  })

  it("NF-UNIT-ROLES-08: permissions missing → 400 (was: wiped all permissions)", async () => {
    await expectValidation400(await json("PUT", `${BASE}/cr_1/permissions`, {}))
    expect(repo.setRolePermissions).not.toHaveBeenCalled()
  })

  it("NF-UNIT-ROLES-09: unknown permission id → 400, nothing stored", async () => {
    await expectValidation400(await json("PUT", `${BASE}/cr_1/permissions`, { permissions: ["cases:read", "root:everything"] }))
    expect(repo.setRolePermissions).not.toHaveBeenCalled()
  })

  it("NF-UNIT-ROLES-10: more than 100 permission entries → 400 with a single too_big issue", async () => {
    const res = await json("PUT", `${BASE}/cr_1/permissions`, { permissions: new Array(5000).fill(0) })
    expect(res.status).toBe(400)
    const body = await res.json() as { details: Array<{ code: string }> }
    expect(body.details).toHaveLength(1)
    expect(body.details[0]?.code).toBe("too_big")
  })

  // ── PATCH / overrides / SSO ─────────────────────────────────────────────────

  it("NF-UNIT-ROLES-11: PATCH with a non-string name → 400; unknown keys are not passed to the repo", async () => {
    await expectValidation400(await json("PATCH", `${BASE}/cr_1`, { name: 5 }))
    expect(repo.updateCustomRole).not.toHaveBeenCalled()

    expect((await json("PATCH", `${BASE}/cr_1`, { name: "Ok", role_id: "other", product_id: "p2" })).status).toBe(200)
    expect(repo.updateCustomRole).toHaveBeenCalledWith("cr_1", "p1", { name: "Ok" })
  })

  it("NF-UNIT-ROLES-12: override with granted not boolean, or missing permission_id → 400 (was 500)", async () => {
    await expectValidation400(await json("PUT", `${BASE}/cr_1/users/u1/overrides`, { permission_id: "cases:read", granted: "yes" }))
    await expectValidation400(await json("PUT", `${BASE}/cr_1/users/u1/overrides`, { granted: true }))
    expect(repo.upsertUserPermissionOverride).not.toHaveBeenCalled()
  })

  it("NF-UNIT-ROLES-13: override with an unknown permission id → 400", async () => {
    await expectValidation400(await json("PUT", `${BASE}/cr_1/users/u1/overrides`, { permission_id: "root:everything", granted: true }))
    expect(repo.upsertUserPermissionOverride).not.toHaveBeenCalled()
  })

  it("NF-UNIT-ROLES-14: SSO mapping without group_name, or blank → 400 (was 500)", async () => {
    await expectValidation400(await json("POST", `${BASE}/cr_1/sso-mappings`, {}))
    await expectValidation400(await json("POST", `${BASE}/cr_1/sso-mappings`, { group_name: "  " }))
    expect(repo.createSsoGroupMapping).not.toHaveBeenCalled()
  })
})
