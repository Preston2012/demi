/**
 * C10: the request body cap, declared once.
 *
 * It lived as a literal in the Fastify constructor, so the refusal could not
 * name it without repeating the number, and a repeated number drifts. Both the
 * server that enforces the cap and the error handler that reports it read this.
 *
 * The value is Fastify's own default, stated explicitly rather than inherited,
 * which is what C-15 asked for.
 */
export const REQUEST_BODY_LIMIT_BYTES = 1_048_576;
