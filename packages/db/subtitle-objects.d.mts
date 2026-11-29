export interface SubtitleObjectMetadata {
  payloadKey: string;
  payloadSha256: string;
  payloadBytes: number;
  cueCount: number;
}
export interface SubtitleStorageConfig { origin: string; key: string }
export const SUBTITLE_BUCKET: string;
export const MAX_SUBTITLE_BYTES: number;
export function hashBody(body: string | Uint8Array): string;
export function verificationSignature(platform: string, video: string, nonce: string, timestamp: string, secret: string | undefined): string;
export function verifyChallenge(request: Request, platform: string, video: string, secret?: string, now?: number): string | null;
export function descriptor(value: unknown): SubtitleObjectMetadata;
export function storageConfig(env?: Record<string,string | undefined>, expectedProject?: string): SubtitleStorageConfig;
export function readBounded(response: Response, maximum: number): Promise<Buffer>;
export function validateBody(body: Uint8Array, metadata: SubtitleObjectMetadata): unknown[];
export function readSubtitleObject(metadata: SubtitleObjectMetadata, config?: SubtitleStorageConfig, fetcher?: typeof fetch): Promise<{body: Buffer; cues: unknown[]}>;
export function verifyPrivateBucket(config: SubtitleStorageConfig, fetcher?: typeof fetch): Promise<void>;
export function uploadVerifiedObject(body: Uint8Array, metadata: SubtitleObjectMetadata, config: SubtitleStorageConfig, fetcher?: typeof fetch): Promise<void>;
