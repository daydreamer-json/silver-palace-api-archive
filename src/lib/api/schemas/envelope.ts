import { z } from 'zod';

export function loose<T extends z.ZodRawShape>(shape: T): z.ZodObject<T, z.core.$catchall<z.ZodUnknown>> {
  return z.object(shape).catchall(z.unknown());
}

// Outer lys envelope is plain JSON; `data` is base64 AES-256-GCM and decrypted by the client.
export const lysEnvelopeSchema = z
  .object({
    code: z.number(),
    message: z.string().nullable().optional(),
    data: z.string().nullable().optional(),
  })
  .catchall(z.unknown());

export type LysEnvelope = z.infer<typeof lysEnvelopeSchema>;
