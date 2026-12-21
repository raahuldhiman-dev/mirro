import { z } from 'zod';

/** Object types required by the brief. */
export const OBJECT_TYPES = ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame'] as const;
export type ObjectType = (typeof OBJECT_TYPES)[number];

export const MAX_TEXT = 10_000;
export const MAX_OBJECTS_PER_BOARD = 5_000;

const num = z.number().finite().min(-1e7).max(1e7);

/** Body of POST /api/boards/{id}/objects (brief contract). Extra fields are ours and optional. */
export const createObjectSchema = z.object({
  type: z.enum(OBJECT_TYPES),
  x: num,
  y: num,
  w: num.default(160),
  h: num.default(120),
  text: z.string().max(MAX_TEXT).default(''),
  color: z.string().max(32).optional(),
  from: z.string().max(64).optional(),
  to: z.string().max(64).optional(),
});
export type CreateObjectInput = z.infer<typeof createObjectSchema>;

/** Body of PATCH: any subset of fields; type is immutable. */
export const patchObjectSchema = createObjectSchema.omit({ type: true }).partial().strict();
export type PatchObjectInput = z.infer<typeof patchObjectSchema>;
