// Route schemas. Input schemas validate; a response schema also whitelists what leaves, since the serializer drops
// every member it does not name, and writes the named ones in the order listed here.
const whole = { type: "integer" } as const;
const text = { type: "string" } as const;
const id = { type: "string", format: "uuid" } as const;
const timestamp = { type: "string", format: "date-time" } as const;

/** Whole credits, as the payments and markets services carry them. */
const credits = { type: "integer", minimum: 1, maximum: 1_000_000 } as const;
const userRef = { type: "string", minLength: 1, maxLength: 255 } as const;

function shape<const P extends Record<string, unknown>>(properties: P) {
  return { type: "object", properties } as const;
}

/** A request body that names every member it accepts and refuses any other. */
function strictBody<const P extends Record<string, unknown>>(required: readonly (keyof P & string)[], properties: P) {
  return { type: "object", additionalProperties: false, required, properties } as const;
}

// A problem may carry members beyond the fixed ones (RFC 9457), and lists the wrong fields of an invalid request.
export const problemSchema = {
  ...shape({
    type: text,
    title: text,
    status: whole,
    detail: text,
    instance: text,
    code: text,
    errors: { type: "array", items: shape({ field: text, message: text }) },
  }),
  additionalProperties: true,
} as const;

const failures = { "4xx": problemSchema, "5xx": problemSchema } as const;

const funding = shape({ marketId: id, amount: whole, fundedAt: timestamp });

export const schemas = {
  health: {
    response: { 200: shape({ status: text }), ...failures },
  },

  // Internal API.
  fundMarket: {
    body: strictBody(["marketId", "tenantId", "creatorId", "amount"], { marketId: id, tenantId: id, creatorId: userRef, amount: credits }),
    response: { 200: funding, 201: funding, ...failures },
  },
  debitCredits: {
    body: strictBody(["withdrawalId", "tenantId", "userId", "amount"], { withdrawalId: id, tenantId: id, userId: userRef, amount: credits }),
    response: { 200: shape({ withdrawalId: id, status: text }), ...failures },
  },
};
