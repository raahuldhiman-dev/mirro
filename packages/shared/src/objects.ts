import { z } from 'zod';

/** Object types required by the brief. */
export const OBJECT_TYPES = ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame'] as const;
export type ObjectType = (typeof OBJECT_TYPES)[number];

export const MAX_TEXT = 10_000;
export const MAX_OBJECTS_PER_BOARD = 5_000;

const num = z.number().finite().min(-1e7).max(1e7);

const fields = {
  x: num,
  y: num,
  w: num,
  h: num,
  text: z.string().max(MAX_TEXT),
  color: z.string().max(32),
  from: z.string().max(64),
  to: z.string().max(64),
};

/** Body of POST /api/boards/{id}/objects (brief contract). Extra fields are ours and optional. */
export const createObjectSchema = z.object({
  type: z.enum(OBJECT_TYPES),
  x: fields.x,
  y: fields.y,
  w: fields.w.default(160),
  h: fields.h.default(120),
  text: fields.text.default(''),
  color: fields.color.optional(),
  from: fields.from.optional(),
  to: fields.to.optional(),
});
export type CreateObjectInput = z.infer<typeof createObjectSchema>;

/**
 * Body of PATCH: any subset of fields, type is immutable. Deliberately built from the plain
 * fields (no defaults): zod applies defaults inside .partial(), which would silently reset
 * w/h/text on every PATCH that omitted them.
 */
export const patchObjectSchema = z.object(fields).partial().strict();
export type PatchObjectInput = z.infer<typeof patchObjectSchema>;
