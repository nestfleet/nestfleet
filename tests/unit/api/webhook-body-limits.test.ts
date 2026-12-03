/**
 * Unit tests: body-size limits on webhooks that read the body BEFORE authenticating
 *
 * /webhooks/* is outside the /api/* cap and Caddy sets none. Limits (src/api/index.ts):
 *   contact-form, chat (public widgets)  64 KB
 *   github (HMAC needs the raw body)      25 MB — GitHub's own payload cap
 *   stripe (signature needs raw body)      5 MB
 *   email, external                      none — they authenticate first; Postmark inbound can
 *                                         carry 35 MB of attachments and a 413 would lose mail
 *
 * Also proves the limiter does not alter the raw bytes the signature checks read: a correctly
 * signed GitHub / Stripe request under the limit still verifies; a wrongly signed one still fails.
 *
 * NF-UNIT-WHL-01 through NF-UNIT-WHL-09
 */

import { createHmac } from "node:crypto"
import { describe, it, expect, vi, beforeAll } from "vitest"
import Stripe from "stripe"

const { GH_SECRET, STRIPE_SECRET, EMAIL_SECRET } = vi.hoisted(() => ({
  GH_SECRET:     "test-only-github-webhook-secret",
  STRIPE_SECRET: "whsec_test_only_secret",
  EMAIL_SECRET:  "test-only-email-webhook-secret-0123456789",
}))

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
    BILLING_ENABLED:       true,
    PROVISIONING_ENABLED:  false,
    NESTFLEET_CLOUD_URL:   "https://cloud.nestfleet.dev",
    GITHUB_WEBHOOK_SECRET: GH_SECRET,
    STRIPE_WEBHOOK_SECRET: STRIPE_SECRET,
    STRIPE_SECRET_KEY:     "sk_test_unit_only",
    EMAIL_WEBHOOK_SECRET:  EMAIL_SECRET,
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
// GitHub: product without per-product secret → falls back to GITHUB_WEBHOOK_SECRET
vi.mock("../../../src/infra/db/repositories/products.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/infra/db/repositories/products.js")>()),
  findProductById: vi.fn(async (id: string) => ({ product_id: id, ci_config: null })),
}))
// Stripe: keep signature verification real, stub only the business handler
vi.mock("../../../src/billing/webhook.js", () => ({ handleStripeEvent: vi.fn(async () => undefined) }))

const KB = 1024
const MB = 1024 * KB

/** Valid JSON of roughly `bytes` size. */
const jsonOfSize = (bytes: number) => JSON.stringify({ pad: "x".repeat(bytes) })

describe("webhook body limits (unit)", () => {
  let app: Awaited<typeof import("../../../src/api/index.js")>["app"]

  beforeAll(async () => {
    app = (await import("../../../src/api/index.js")).app
  })

  const post = (path: string, body: string, headers: Record<string, string> = {}) =>
    app.request(path, { method: "POST", body, headers: { "Content-Type": "application/json", ...headers } })

  it("NF-UNIT-WHL-01: contact-form over 64 KB → 413 JSON, with CORS header so the widget can read it", async () => {
    const res = await post("/webhooks/contact-form/submit/p1", jsonOfSize(100 * KB), { Origin: "https://customer.example" })
    expect(res.status).toBe(413)
    expect(res.headers.get("access-control-allow-origin")).toBe("*")
    expect(await res.json()).toEqual({ error: "PAYLOAD_TOO_LARGE", message: "Request body too large" })
  })

  it("NF-UNIT-WHL-02: contact-form with a maximal valid form (all fields at max) is NOT limited", async () => {
    const body = JSON.stringify({
      public_key: "pk_" + "a".repeat(64), name: "n".repeat(200), email: `${"e".repeat(300)}@x.io`,
      subject: "s".repeat(300), message: "m".repeat(10_000),
    })
    const res = await post("/webhooks/contact-form/submit/p1", body)
    expect(res.status).not.toBe(413)
  })

  it("NF-UNIT-WHL-03: chat message over 64 KB → 413; a maximal valid message is not limited", async () => {
    expect((await post("/webhooks/chat/message/p1", jsonOfSize(100 * KB))).status).toBe(413)
    const body = JSON.stringify({
      public_key: "pk_" + "a".repeat(64), session_id: "s".repeat(100),
      name: "n".repeat(200), email: "e".repeat(320), message: "m".repeat(4_000),
    })
    expect((await post("/webhooks/chat/message/p1", body)).status).not.toBe(413)
  })

  const ghSign = (body: string, secret = GH_SECRET) =>
    "sha256=" + createHmac("sha256", secret).update(body).digest("hex")

  it("NF-UNIT-WHL-04: github over 25 MB → 413 before signature work", async () => {
    const body = jsonOfSize(26 * MB)
    const res = await post("/webhooks/github/events/p1", body, { "X-GitHub-Event": "ping", "X-Hub-Signature-256": ghSign(body) })
    expect(res.status).toBe(413)
  })

  it("NF-UNIT-WHL-05: github 2 MB correctly signed → passes the limit AND the signature check", async () => {
    const body = JSON.stringify({ zen: "ok", hook_id: 1, pad: "x".repeat(2 * MB) })
    const res = await post("/webhooks/github/events/p1", body, { "X-GitHub-Event": "ping", "X-Hub-Signature-256": ghSign(body) })
    expect(res.status).not.toBe(413)
    expect(res.status).not.toBe(400) // 400 = missing/invalid signature or invalid JSON
  })

  it("NF-UNIT-WHL-06: github with a wrong signature still fails verification (limiter did not bypass it)", async () => {
    const body = JSON.stringify({ zen: "ok", hook_id: 1 })
    const res = await post("/webhooks/github/events/p1", body, { "X-GitHub-Event": "ping", "X-Hub-Signature-256": ghSign(body, "wrong") })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "Invalid webhook signature" })
  })

  const stripeSign = (payload: string, secret = STRIPE_SECRET) =>
    new Stripe("sk_test_unit_only").webhooks.generateTestHeaderString({ payload, secret })

  it("NF-UNIT-WHL-07: stripe over 5 MB → 413", async () => {
    const body = jsonOfSize(6 * MB)
    expect((await post("/webhooks/stripe", body, { "stripe-signature": stripeSign(body) })).status).toBe(413)
  })

  it("NF-UNIT-WHL-08: stripe 1 MB correctly signed → verified and handled; wrong signature → 400", async () => {
    const body = JSON.stringify({ id: "evt_1", object: "event", type: "invoice.paid", data: { object: { pad: "x".repeat(1 * MB) } } })
    const ok = await post("/webhooks/stripe", body, { "stripe-signature": stripeSign(body) })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ received: true })

    const bad = await post("/webhooks/stripe", body, { "stripe-signature": stripeSign(body, "whsec_wrong") })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toEqual({ error: "INVALID_SIGNATURE" })
  })

  it("NF-UNIT-WHL-09: email webhook is deliberately NOT size-limited (Postmark attachments up to 35 MB)", async () => {
    // Authenticated 40 MB body reaches the handler: rejected by payload validation (400), not 413
    const res = await post("/webhooks/email/inbound/p1", jsonOfSize(40 * MB), { "X-Webhook-Secret": EMAIL_SECRET })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe("Invalid Postmark inbound payload")
  })
})
