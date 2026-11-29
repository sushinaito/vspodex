import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1StreamReadStore } from './d1-read-store';
import { createPostgresStreamReadStore } from './postgres-read-store';
export type StreamReadStore = ReturnType<typeof createPostgresStreamReadStore>;
export function getStreamReadStore(): StreamReadStore { return getNativeWebStore(createD1StreamReadStore) ?? createPostgresStreamReadStore(); }
