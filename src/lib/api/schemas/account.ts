import { z } from 'zod';
import { loose } from './envelope.js';

// Token response shared by safeLogin and fetchCurrentToken (17 fields,
// verified against the live server; cache reissue nulls identityType and
// privacyAgreementStatus).
export const TokenResponseSchema = loose({
  loginStatus: z.string().optional(),
  channelUid: z.string().optional(),
  channelToken: z.string().optional(),
  idToken: z.string().nullable().optional(),
  heiToken: z.string().optional(),
  expireTime: z.number().optional(),
  sdkUid: z.string().optional(),
  serverId: z.string().optional(),
  subChannelName: z.string().nullable().optional(),
  platform: z.string().optional(),
  passportId: z.number().optional(),
  identityType: z.number().nullable().optional(),
  privacyAgreementStatus: z.number().nullable().optional(),
  status: z.number().optional(),
  cancellingExpireAt: z.number().nullable().optional(),
  firstLoginToApp: z.boolean().optional(),
  unionid: z.string().optional(),
});
export type TokenResponse = z.infer<typeof TokenResponseSchema>;
