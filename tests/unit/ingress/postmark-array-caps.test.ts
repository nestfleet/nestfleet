/**
 * Unit tests: Postmark inbound schema array caps — OPS-M-10 §3.3
 *
 * The inbound email webhook is unauthenticated external input. zod 4 (4.6.6+) rejects an
 * oversized array BEFORE validating its elements — but only when the schema declares
 * `.max()`. These tests prove the caps exist AND that the early-reject path is taken:
 * an oversized array of invalid elements yields exactly ONE `too_big` issue, not one issue
 * per bad element (GHSA-mrhx-c7xc-m3w5).
 *
 * Route-level coverage of the same caps: tests/unit/api/zod4-array-caps.test.ts
 *
 * NF-UNIT-ZOD4-03 through NF-UNIT-ZOD4-08
 */

import { describe, it, expect } from "vitest"
import { PostmarkInboundSchema, parsePostmarkInbound } from "../../../src/email/parser.js"

const HEADERS_MAX     = 1000
const ATTACHMENTS_MAX = 200

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    MessageID: "zod4-cap-test@example.com",
    From:      "alice@example.com",
    To:        "support@example.com",
    Subject:   "Cap test",
    TextBody:  "Body",
    ...overrides,
  }
}

const headers     = (n: number) => Array.from({ length: n }, (_, i) => ({ Name: `X-H-${i}`, Value: "v" }))
const attachments = (n: number) => Array.from({ length: n }, (_, i) => ({ Name: `a${i}.txt` }))

describe("OPS-M-10: PostmarkInboundSchema array caps", () => {
  it("NF-UNIT-ZOD4-03: exactly 1000 Headers → accepted", () => {
    const res = PostmarkInboundSchema.safeParse(payload({ Headers: headers(HEADERS_MAX) }))
    expect(res.success).toBe(true)
  })

  it("NF-UNIT-ZOD4-04: 1001 Headers → rejected with exactly one too_big issue on Headers", () => {
    const res = PostmarkInboundSchema.safeParse(payload({ Headers: headers(HEADERS_MAX + 1) }))
    expect(res.success).toBe(false)
    expect(res.error?.issues).toHaveLength(1)
    expect(res.error?.issues[0]).toMatchObject({ code: "too_big", path: ["Headers"], maximum: HEADERS_MAX })
  })

  it("NF-UNIT-ZOD4-05: exactly 200 Attachments → accepted; parse function counts them", () => {
    const raw = payload({ Attachments: attachments(ATTACHMENTS_MAX) })
    expect(PostmarkInboundSchema.safeParse(raw).success).toBe(true)
    expect(parsePostmarkInbound(raw).attachmentCount).toBe(ATTACHMENTS_MAX)
  })

  it("NF-UNIT-ZOD4-06: 201 Attachments → rejected with exactly one too_big issue on Attachments", () => {
    const res = PostmarkInboundSchema.safeParse(payload({ Attachments: attachments(ATTACHMENTS_MAX + 1) }))
    expect(res.success).toBe(false)
    expect(res.error?.issues).toHaveLength(1)
    expect(res.error?.issues[0]).toMatchObject({ code: "too_big", path: ["Attachments"], maximum: ATTACHMENTS_MAX })
  })

  it("NF-UNIT-ZOD4-07: attack shape — 200,000 INVALID header entries → exactly one too_big issue (early reject)", () => {
    // Without the cap (or on the zod/v3 engine) this builds 200,000 issues (~65 MB heap).
    const res = PostmarkInboundSchema.safeParse(payload({ Headers: new Array<number>(200_000).fill(0) }))
    expect(res.success).toBe(false)
    expect(res.error?.issues).toHaveLength(1)
    expect(res.error?.issues[0]).toMatchObject({ code: "too_big", path: ["Headers"] })
  })

  it("NF-UNIT-ZOD4-08: parsePostmarkInbound throws on 1001 Headers (cap applies to the parse function too)", () => {
    expect(() => parsePostmarkInbound(payload({ Headers: headers(HEADERS_MAX + 1) }))).toThrow()
  })
})
