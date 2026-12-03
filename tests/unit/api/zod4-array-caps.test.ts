/**
 * Unit tests: request-facing array caps at the HTTP boundary — OPS-M-10 §3.3
 *
 * zod 4 (4.6.6+) rejects an oversized array BEFORE validating its elements, but only when
 * the schema declares `.max()`. A schema-level test is not enough: these tests go through
 * the real Hono `app` (body limits from OPS-M-09, auth, route handler, error formatting)
 * with repositories mocked, and assert for every capped field:
 *   - max items     → not rejected by validation (handler reaches the repo → 2xx)
 *   - max + 1 items → validation error carrying exactly ONE `too_big` issue on that field
 *   - attack shape  → 5,000 invalid (non-string) elements → still ONE issue, tiny response
 *
 * Validation status per route (read from the handlers, not invented):
 *   users POST/PUT, knowledge-assets POST, email webhook → 400, issues in `details`
 *   notification-preferences PUT → 422, issues JSON-encoded in `message` (zod error.message)
 *
 * NF-UNIT-ZOD4-10 through NF-UNIT-ZOD4-33 (three per capped field, see CASES)
 */

import { describe, it, expect, vi, beforeAll } from "vitest"

// vi.hoisted: vi.mock factories are hoisted above plain top-level consts.
const { WEBHOOK_SECRET } = vi.hoisted(() => ({ WEBHOOK_SECRET: "test-only-email-webhook-secret-0123456789" }))

vi.mock("../../../src/shared/config.js", () => ({
  config: {
    JWT_SECRET:            "test-secret-32-chars-minimum-ok!",
    SECRET_ENCRYPTION_KEY: "a".repeat(64),
    DATABASE_URL:          "postgres://localhost/nestfleet_test",
    LLM_PROVIDER:          "anthropic",
    LLM_API_KEY:           "sk-ant-test",
    NODE_ENV:              "test",
    PORT:                  3001,
    BCRYPT_ROUNDS:         4, // bcryptjs minimum — keeps the create-user happy path fast
    REGISTRATION_ENABLED:  false,
    BILLING_ENABLED:       false,
    PROVISIONING_ENABLED:  false,
    NESTFLEET_CLOUD_URL:   "https://cloud.nestfleet.dev",
    EMAIL_WEBHOOK_SECRET:  WEBHOOK_SECRET,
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

// ── Repository mocks (only the functions the four handlers call) ──────────────

interface UserRowLike {
  user_id: string; email: string; password_hash: string; display_name: string | null
  roles: string[]; product_ids: string[]; is_system: boolean; created_at: Date; updated_at: Date
}

const userRow = (over: Partial<UserRowLike> = {}): UserRowLike => ({
  user_id: "u_target", email: "target@example.com", password_hash: "x", display_name: null,
  roles: ["operator"], product_ids: [], is_system: false,
  created_at: new Date(0), updated_at: new Date(0), ...over,
})

vi.mock("../../../src/infra/db/repositories/operator-users.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/infra/db/repositories/operator-users.js")>()),
  findOperatorUserByEmail: vi.fn(async () => null),
  findOperatorUserById:    vi.fn(async (id: string) => userRow({ user_id: id })),
  createOperatorUser:      vi.fn(async (i: { email: string; roles?: string[]; product_ids?: string[] }) =>
    userRow({ email: i.email, roles: i.roles ?? [], product_ids: i.product_ids ?? [] })),
  updateOperatorUser:      vi.fn(async (id: string, u: { roles?: string[]; product_ids?: string[] }) =>
    userRow({ user_id: id, ...(u.roles ? { roles: u.roles } : {}), ...(u.product_ids ? { product_ids: u.product_ids } : {}) })),
}))
vi.mock("../../../src/infra/db/repositories/audit-events.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/infra/db/repositories/audit-events.js")>()),
  createAuditEvent: vi.fn(async () => ({})),
}))
vi.mock("../../../src/infra/db/repositories/knowledge-assets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/infra/db/repositories/knowledge-assets.js")>()),
  createKnowledgeAsset: vi.fn(async (i: { asset_type: string; title: string }) => ({
    asset_id: "ka_1", status: "proposed", asset_type: i.asset_type, title: i.title,
  })),
}))
vi.mock("../../../src/infra/db/repositories/products.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/infra/db/repositories/products.js")>()),
  setNotificationPreferences: vi.fn(async () => undefined),
}))
vi.mock("../../../src/ingress/signal-ingress.js", () => ({
  ingestEmailSignal: vi.fn().mockResolvedValue({
    duplicate: false, signalId: "sig_1", caseId: "case_1",
    conversationId: "conv_1", identityId: "ident_1",
  }),
}))

import { signJwt } from "../../../src/auth/jwt.js"

// ── Cases ─────────────────────────────────────────────────────────────────────

const KB = 1024

interface CapCase {
  /** Test IDs for the [max, max+1, attack] tests of this case. */
  ids:              readonly [string, string, string]
  label:            string
  method:           "POST" | "PUT"
  path:             string
  headers:          Record<string, string>
  field:            string
  max:              number
  validItem:        unknown
  /** Full request body with `arr` placed in the capped field; everything else valid. */
  body:             (arr: unknown[]) => Record<string, unknown>
  validationStatus: number
  /** Route body-size limit (src/api/index.ts) the attack payload must stay under. */
  bodyLimit:        number
}

const admin = () => ({
  Authorization: `Bearer ${signJwt({ sub: "u_admin", email: "admin@example.com", roles: ["admin"], productIds: [] })}`,
})

const kaBase = {
  caseId: "case_1", assetType: "faq", title: "Cap test asset",
  content: "This content is long enough to pass the min length.",
}
const postmarkBase = {
  MessageID: "zod4-cap@example.com", From: "alice@example.com", To: "support@example.com",
  Subject: "Cap test", TextBody: "Body",
}

const CASES: CapCase[] = [
  {
    ids: ["NF-UNIT-ZOD4-10", "NF-UNIT-ZOD4-11", "NF-UNIT-ZOD4-12"],
    label: "POST /api/v1/users roles", method: "POST", path: "/api/v1/users", headers: {},
    field: "roles", max: 20, validItem: "operator",
    body: (arr) => ({ email: "new@example.com", password: "password123", roles: arr }),
    validationStatus: 400, bodyLimit: 64 * KB,
  },
  {
    ids: ["NF-UNIT-ZOD4-13", "NF-UNIT-ZOD4-14", "NF-UNIT-ZOD4-15"],
    label: "POST /api/v1/users productIds", method: "POST", path: "/api/v1/users", headers: {},
    field: "productIds", max: 500, validItem: "prod_x",
    body: (arr) => ({ email: "new@example.com", password: "password123", roles: ["operator"], productIds: arr }),
    validationStatus: 400, bodyLimit: 64 * KB,
  },
  {
    ids: ["NF-UNIT-ZOD4-16", "NF-UNIT-ZOD4-17", "NF-UNIT-ZOD4-18"],
    label: "PUT /api/v1/users/:id roles", method: "PUT", path: "/api/v1/users/u_target", headers: {},
    field: "roles", max: 20, validItem: "operator",
    body: (arr) => ({ roles: arr }),
    validationStatus: 400, bodyLimit: 64 * KB,
  },
  {
    ids: ["NF-UNIT-ZOD4-19", "NF-UNIT-ZOD4-20", "NF-UNIT-ZOD4-21"],
    label: "PUT /api/v1/users/:id productIds", method: "PUT", path: "/api/v1/users/u_target", headers: {},
    field: "productIds", max: 500, validItem: "prod_x",
    body: (arr) => ({ productIds: arr }),
    validationStatus: 400, bodyLimit: 64 * KB,
  },
  {
    ids: ["NF-UNIT-ZOD4-22", "NF-UNIT-ZOD4-23", "NF-UNIT-ZOD4-24"],
    label: "POST knowledge-assets sourceRefs", method: "POST", path: "/api/v1/products/p1/knowledge-assets", headers: {},
    field: "sourceRefs", max: 100, validItem: "ref",
    body: (arr) => ({ ...kaBase, sourceRefs: arr }),
    validationStatus: 400, bodyLimit: 1024 * KB,
  },
  {
    ids: ["NF-UNIT-ZOD4-25", "NF-UNIT-ZOD4-26", "NF-UNIT-ZOD4-27"],
    label: "PUT notification-preferences email_disabled_events", method: "PUT",
    path: "/api/v1/products/p1/notification-preferences", headers: {},
    field: "email_disabled_events", max: 100, validItem: "case.created",
    body: (arr) => ({ email_disabled_events: arr }),
    validationStatus: 422, bodyLimit: 64 * KB,
  },
  {
    ids: ["NF-UNIT-ZOD4-28", "NF-UNIT-ZOD4-29", "NF-UNIT-ZOD4-30"],
    label: "POST /webhooks/email/inbound Headers", method: "POST", path: "/webhooks/email/inbound/p1",
    headers: { "X-Webhook-Secret": WEBHOOK_SECRET },
    field: "Headers", max: 1000, validItem: { Name: "X-Test", Value: "v" },
    body: (arr) => ({ ...postmarkBase, Headers: arr }),
    validationStatus: 400, bodyLimit: 1024 * KB, // no route limit today; keep the probe modest anyway
  },
  {
    ids: ["NF-UNIT-ZOD4-31", "NF-UNIT-ZOD4-32", "NF-UNIT-ZOD4-33"],
    label: "POST /webhooks/email/inbound Attachments", method: "POST", path: "/webhooks/email/inbound/p1",
    headers: { "X-Webhook-Secret": WEBHOOK_SECRET },
    field: "Attachments", max: 200, validItem: { Name: "a.txt" },
    body: (arr) => ({ ...postmarkBase, Attachments: arr }),
    // Attachments is z.array(z.unknown()) — elements can't be "invalid", but the cap still
    // short-circuits before element processing; the attack probe below just checks size.
    validationStatus: 400, bodyLimit: 1024 * KB,
  },
]

const ATTACK_ELEMENTS = 5_000

/** Pull zod issues out of a validation response, per the route's own error format. */
function extractIssues(c: CapCase, json: Record<string, unknown>): unknown[] {
  if (c.validationStatus === 422) {
    // notification-prefs returns { error, message: parsed.error.message }; in zod 4 that
    // message is the JSON-encoded issues array.
    return JSON.parse(String(json["message"])) as unknown[]
  }
  return json["details"] as unknown[]
}

describe("OPS-M-10: request-facing array caps at the route boundary", () => {
  let app: Awaited<typeof import("../../../src/api/index.js")>["app"]

  beforeAll(async () => {
    const mod = await import("../../../src/api/index.js")
    app = mod.app
  })

  const send = (c: CapCase, body: string) =>
    app.request(c.path, {
      method:  c.method,
      body,
      headers: { "Content-Type": "application/json", ...admin(), ...c.headers },
    })

  for (const c of CASES) {
    describe(c.label, () => {
      it(`${c.ids[0]}: ${c.max} items (= max) → passes validation, handler succeeds`, async () => {
        const res = await send(c, JSON.stringify(c.body(new Array<unknown>(c.max).fill(c.validItem))))
        const text = await res.text()
        expect(res.status, text).toBeGreaterThanOrEqual(200)
        expect(res.status, text).toBeLessThan(300)
      })

      it(`${c.ids[1]}: ${c.max + 1} items (max + 1) → ${c.validationStatus} with exactly one too_big issue`, async () => {
        const res = await send(c, JSON.stringify(c.body(new Array<unknown>(c.max + 1).fill(c.validItem))))
        expect(res.status).toBe(c.validationStatus)
        const issues = extractIssues(c, await res.json() as Record<string, unknown>)
        expect(issues).toHaveLength(1)
        expect(issues[0]).toMatchObject({ code: "too_big", path: [c.field], maximum: c.max })
      })

      it(`${c.ids[2]}: ${ATTACK_ELEMENTS} invalid elements → ${c.validationStatus}, one issue, response < 5 KB`, async () => {
        const payload = JSON.stringify(c.body(new Array<number>(ATTACK_ELEMENTS).fill(0)))
        // Must reach the validator, not be stopped by the OPS-M-09 body limit (413).
        expect(payload.length).toBeLessThan(c.bodyLimit)

        const res = await send(c, payload)
        const text = await res.text()
        expect(res.status).toBe(c.validationStatus)
        expect(text.length).toBeLessThan(5 * KB)
        const issues = extractIssues(c, JSON.parse(text) as Record<string, unknown>)
        expect(issues).toHaveLength(1)
        expect(issues[0]).toMatchObject({ code: "too_big", path: [c.field] })
      })
    })
  }
})
