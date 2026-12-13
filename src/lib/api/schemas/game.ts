import { z } from 'zod';
import { loose } from './envelope.js';

export const ClientUrlAreaSchema = loose({
  urls: loose({
    AnnouncementUrl: z.string().optional(),
    GachaRecordUrl: z.string().optional(),
    HotUpdateUrl: z.string().optional(),
    ServerUrl: z.string().optional(),
  }).optional(),
  worlds: z.array(z.unknown()).optional(),
});
export type ClientUrlArea = z.infer<typeof ClientUrlAreaSchema>;

export const QueryClientUrlDataSchema = loose({
  configured: z.boolean().optional(),
  audit: z.boolean().optional(),
  ea: z.boolean().optional(),
  area: z.string().optional(),
  region: z.string().optional(),
  areas: z.array(z.string()).optional(),
  urls: z.record(z.string(), ClientUrlAreaSchema).optional(),
});
export type QueryClientUrlData = z.infer<typeof QueryClientUrlDataSchema>;

export const QueryClientUrlSchema = loose({
  ReqResult: z.string().optional(),
  ErrorCode: z.string().optional(),
  Ext: z.string().optional(),
  Data: QueryClientUrlDataSchema.nullable().optional(),
});
export type QueryClientUrl = z.infer<typeof QueryClientUrlSchema>;

export const QueryVersionResEntrySchema = loose({
  ver: z.string().optional(),
  addr: z.string().optional(),
  addrs: z.array(z.string()).optional(),
  enableAuth: z.boolean().optional(),
  hot_update: z.boolean().optional(),
  audit: z.boolean().optional(),
});
export type QueryVersionResEntry = z.infer<typeof QueryVersionResEntrySchema>;

export const QueryVersionResSchema = loose({
  ReqResult: z.string().optional(),
  ErrorCode: z.string().optional(),
  Ext: z.string().optional(),
  Data: z.array(QueryVersionResEntrySchema).nullable().optional(),
});
export type QueryVersionRes = z.infer<typeof QueryVersionResSchema>;
