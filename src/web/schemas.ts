// JSON schemas of the routes: they validate input and shape output. A response schema also lists what may leave; a
// field that is not named here is dropped by the serializer.
const integer = { type: "integer" } as const;
const uuid = { type: "string", format: "uuid" } as const;
/** Whole credits, as payments and markets carry them. */
const amount = { type: "integer", minimum: 1, maximum: 1_000_000 } as const;
const dateTime = { type: "string", format: "date-time" } as const;
const userIdText = { type: "string", minLength: 1, maxLength: 255 } as const;

const fieldError = {
  type: "object",
  properties: { field: { type: "string" }, message: { type: "string" } },
} as const;

// RFC 9457 allows extension members next to the fixed ones; a problem may also list the fields that are wrong.
export const problemSchema = {
  type: "object",
  additionalProperties: true,
  properties: {
    type: { type: "string" },
    title: { type: "string" },
    status: integer,
    detail: { type: "string" },
    instance: { type: "string" },
    code: { type: "string" },
    errors: { type: "array", items: fieldError },
  },
} as const;

const errorResponses = { "4xx": problemSchema, "5xx": problemSchema } as const;

const fundedResponse = {
  type: "object",
  properties: { marketId: uuid, amount: integer, fundedAt: dateTime },
} as const;

export const schemas = {
  health: {
    response: {
      200: { type: "object", properties: { status: { type: "string" } } },
      ...errorResponses,
    },
  },

  // The internal API.
  fundMarket: {
    body: {
      type: "object",
      additionalProperties: false,
      required: ["marketId", "tenantId", "creatorId", "amount"],
      properties: { marketId: uuid, tenantId: uuid, creatorId: userIdText, amount },
    },
    response: {
      200: fundedResponse,
      201: fundedResponse,
      ...errorResponses,
    },
  },
  debitCredits: {
    body: {
      type: "object",
      additionalProperties: false,
      required: ["withdrawalId", "tenantId", "userId", "amount"],
      properties: { withdrawalId: uuid, tenantId: uuid, userId: userIdText, amount },
    },
    response: {
      200: { type: "object", properties: { withdrawalId: uuid, status: { type: "string" } } },
      ...errorResponses,
    },
  },
};
