// JSON schemas of the routes: they validate input and shape output. A response schema also lists what may leave; a
// field that is not named here is dropped by the serializer.
const integer = { type: "integer" } as const;

// RFC 9457 allows extension members next to the fixed ones.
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
  },
} as const;

const errorResponses = { "4xx": problemSchema, "5xx": problemSchema } as const;

export const schemas = {
  health: {
    response: {
      200: { type: "object", properties: { status: { type: "string" } } },
      ...errorResponses,
    },
  },
};
