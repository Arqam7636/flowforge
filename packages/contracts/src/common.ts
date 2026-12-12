import { z } from 'zod';

export const Uuid = z
  .uuid()
  .meta({ id: 'Uuid', description: 'UUID (v7 for server-generated ids).' });
export const Timestamp = z.iso
  .datetime({ offset: true })
  .meta({ id: 'Timestamp', description: 'RFC 3339 timestamp (UTC).' });

/** Any JSON value. Kept opaque in the contract; nodes and triggers define their own shapes. */
export const JsonValue: z.ZodType<unknown> = z
  .unknown()
  .meta({ id: 'JsonValue', description: 'Arbitrary JSON value.' });

export const Role = z.enum(['owner', 'admin', 'developer', 'viewer']).meta({ id: 'Role' });
export type Role = z.infer<typeof Role>;

export const ProblemDetails = z
  .object({
    type: z.string().describe('URI reference identifying the problem type.'),
    title: z.string(),
    status: z.number().int(),
    detail: z.string().optional(),
    instance: z.string().optional(),
    code: z.string().optional().describe('Stable machine-readable error code.'),
    requestId: z.string().optional(),
    errors: z
      .array(z.object({ path: z.string(), message: z.string(), code: z.string().optional() }))
      .optional()
      .describe('Field-level validation errors.'),
  })
  .meta({ id: 'ProblemDetails', description: 'RFC 9457 problem details.' });
export type ProblemDetails = z.infer<typeof ProblemDetails>;

export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().max(512).optional(),
});

export const pageOf = <T extends z.ZodType>(item: T, id: string) =>
  z
    .object({
      items: z.array(item),
      nextCursor: z
        .string()
        .nullable()
        .describe('Opaque cursor for the next page; null on the last page.'),
    })
    .meta({ id });

export const listOf = <T extends z.ZodType>(item: T, id: string) =>
  z.object({ items: z.array(item) }).meta({ id });

export const UserRef = z
  .object({ id: Uuid, email: z.string(), displayName: z.string() })
  .meta({ id: 'UserRef' });

/** Passwords: length is what matters (NIST SP 800-63B); no composition rules. */
export const Password = z.string().min(12, 'Use at least 12 characters.').max(256);
export const Email = z
  .email()
  .max(320)
  .transform((s) => s.trim().toLowerCase());
