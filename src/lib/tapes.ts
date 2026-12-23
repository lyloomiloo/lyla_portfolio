// Storage for voice tapes (lylahuang.com/tape). Audio is 16 kHz mono mu-law, one byte per
// sample, so it plays on every browser with no codec to negotiate.
import { Redis } from '@upstash/redis';

export const redis = new Redis({
  url: import.meta.env.KV_REST_API_URL,
  token: import.meta.env.KV_REST_API_TOKEN,
});

export const TTL = 60 * 60 * 24 * 365; // tapes live for a year
export const MAX_BYTES = 16_000 * 180; // three minutes; also under Vercel's 4.5 MB body limit
export const CHUNK = 510_000; // divisible by 3, and under Upstash's request limit once base64'd

export const tapeKey = (id: string) => `tape:${id}`;
export const partKey = (id: string, n: number) => `tape:${id}:${n}`;
export const isId = (raw: unknown): raw is string => typeof raw === 'string' && /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(raw); // random id or chosen link name

export type Tape = { to: string; from: string; audio?: string; parts: number; at: number };
