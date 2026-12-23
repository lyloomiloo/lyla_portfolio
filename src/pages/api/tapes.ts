import type { APIRoute } from 'astro';
import { redis, TTL, MAX_BYTES, CHUNK, tapeKey, partKey, isId, type Tape } from '../../lib/tapes';

export const prerender = false;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

const ALPHA = 'abcdefghijkmnpqrstuvwxyz23456789';
// 80 random bits: the link is the only thing protecting the recording
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => ALPHA[b & 31]).join('');
const label = (v: unknown) => String(v ?? '').trim().slice(0, 24);

// GET /api/tapes?id=<id>  ->  audio bytes, with the label in x-tape
export const GET: APIRoute = async ({ url }) => {
  const id = url.searchParams.get('id');
  if (!isId(id)) return json({ error: 'not found' }, 404);
  try {
    const row = await redis.get<Tape>(tapeKey(id));
    if (!row) return json({ error: 'not found' }, 404);
    const parts = await Promise.all(Array.from({ length: row.parts }, (_, n) => redis.get<string>(partKey(row.audio ?? id, n))));
    if (parts.some(p => typeof p !== 'string')) return json({ error: 'not found' }, 404);
    const audio = Buffer.concat(parts.map(p => Buffer.from(p as string, 'base64')));
    return new Response(new Uint8Array(audio), {
      headers: {
        'content-type': 'application/octet-stream',
        'x-tape': encodeURIComponent(JSON.stringify({ to: row.to, from: row.from })),
        'cache-control': 'private, no-store',
        'x-robots-tag': 'noindex',
      },
    });
  } catch {
    return json({ error: 'unavailable' }, 503);
  }
};

// POST /api/tapes  (audio bytes, label in x-tape)  ->  { id }
// x-tape may carry `name`, a chosen link name; without one the link is a random id
export const POST: APIRoute = async ({ request, clientAddress }) => {
  try {
    if (Number(request.headers.get('content-length') || 0) > MAX_BYTES) return json({ error: 'too large' }, 413);

    // rate limit: 10 tapes per address per hour
    let ip = 'anon';
    try { ip = clientAddress || 'anon'; } catch {}
    const rl = `tape:rl:${ip}`;
    const n = await redis.incr(rl);
    if (n === 1) await redis.expire(rl, 3600);
    if (n > 10) return json({ error: 'slow down' }, 429);

    const audio = Buffer.from(await request.arrayBuffer());
    if (!audio.length) return json({ error: 'empty' }, 400);
    if (audio.length > MAX_BYTES) return json({ error: 'too large' }, 413);
    let meta: { to?: unknown; from?: unknown; name?: unknown } = {};
    try { meta = JSON.parse(decodeURIComponent(request.headers.get('x-tape') || '%7B%7D')) ?? {}; } catch {}

    const name = meta.name || null;
    if (name && !isId(name)) return json({ error: 'bad name' }, 400);
    if (name && await redis.exists(tapeKey(name as string))) return json({ error: 'taken' }, 409);

    const audioId = newId();
    const id = (name as string | null) ?? audioId;
    const parts = Math.ceil(audio.length / CHUNK);
    // audio first, label last: a link only starts working once the whole tape is stored
    await Promise.all(Array.from({ length: parts }, (_, i) =>
      redis.set(partKey(audioId, i), audio.subarray(i * CHUNK, (i + 1) * CHUNK).toString('base64'), { ex: TTL })));
    const row: Tape = { to: label(meta.to), from: label(meta.from), audio: audioId, parts, at: Date.now() };
    // nx: if someone claimed the name during the upload, theirs stays and this audio is dropped
    if (!await redis.set(tapeKey(id), row, { ex: TTL, nx: true })) {
      await redis.del(...Array.from({ length: parts }, (_, i) => partKey(audioId, i)));
      return json({ error: 'taken' }, 409);
    }
    return json({ id });
  } catch {
    return json({ error: 'unavailable' }, 503);
  }
};
