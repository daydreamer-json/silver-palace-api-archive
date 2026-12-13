import { z } from 'zod';
import { loose } from './envelope.js';

export const ManifestRefSchema = loose({
  manifestFileUrl: z.string(),
  manifestFileMd5: z.string(),
});
export type ManifestRef = z.infer<typeof ManifestRefSchema>;

export const LocalizationSchema = loose({
  cdnUrl: z.string().optional(),
  version: z.string().optional(),
});
export type Localization = z.infer<typeof LocalizationSchema>;

export const CheckUpdateSchema = loose({
  launchVersion: z.string().nullable().optional(),
  launchDownloadUrl: z.string().nullable().optional(),
  forceUpdateLauncher: z.boolean().nullable().optional(),
  identityCheckCode: z.number().nullable().optional(),
});
export type CheckUpdate = z.infer<typeof CheckUpdateSchema>;

export const TemplateSchema = loose({
  templateVersion: z.string().optional(),
  cdnPath: z.string().optional(),
  zipMd5: z.string().optional(),
  serverCurrentTimeMs: z.number().optional(),
});
export type Template = z.infer<typeof TemplateSchema>;

export const GameDataSchema = loose({
  mainPackageCdnNodes: z.array(z.string()),
  fullPackageManifest: ManifestRefSchema,
  fileListManifest: ManifestRefSchema,
  diffManifest: ManifestRefSchema.nullable().optional(),
  openCdnAuth: z.boolean().optional(),
  version: loose({ current: z.string().optional() }).nullable().optional(),
});
export type GameData = z.infer<typeof GameDataSchema>;

export const LaunchChangelogSchema = z.record(z.string(), z.array(z.unknown()));
export type LaunchChangelog = z.infer<typeof LaunchChangelogSchema>;

export const MainPackageManifestSchema = loose({
  mainPackageManifest: ManifestRefSchema,
  mainPackageCdnNodes: z.array(z.string()),
  openCdnAuth: z.boolean().optional(),
});
export type MainPackageManifest = z.infer<typeof MainPackageManifestSchema>;
