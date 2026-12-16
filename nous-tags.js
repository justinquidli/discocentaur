// Nous Portal now refuses chat requests that carry no user tag: it answers
// 400 "missing tags", then "missing user tag". This isn't documented; the form
// it accepts is "tags": ["user=<id>"] (checked against the live API in
// December 2026). Free and paid models both accept it, so every Nous request
// gets one.
//
// The id is a short hash of the API key in use: the same for every request on
// that key, and it reveals nothing about the person or the key.
//
// Shared byte-for-byte between TeleCentaur and DiscoCentaur.
import { createHash } from 'node:crypto';

export const NOUS_HOST = 'inference-api.nousresearch.com';

export function nousUserTag(apiKey) {
  return `user=${createHash('sha256').update(String(apiKey ?? '')).digest('hex').slice(0, 16)}`;
}

// Adds the user tag to a chat request body, keeping any tags already there.
export function withNousTag(body, tag) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const tags = Array.isArray(body.tags) ? body.tags : [];
  if (tags.some((t) => String(t).startsWith('user='))) return body;
  return { ...body, tags: [...tags, tag] };
}

function isNousChat(url) {
  try {
    const u = new URL(String(url?.url ?? url));
    return u.hostname === NOUS_HOST && u.pathname.endsWith('/chat/completions');
  } catch { return false; }
}

// A fetch for the OpenAI SDK (its `fetch` option) that tags Nous chat
// requests and passes everything else through untouched.
export function nousFetch(apiKey, baseFetch = globalThis.fetch) {
  const tag = nousUserTag(apiKey);
  return (url, init = {}) => {
    if (!isNousChat(url) || typeof init.body !== 'string') return baseFetch(url, init);
    let body;
    try { body = JSON.parse(init.body); } catch { return baseFetch(url, init); }
    // The SDK already set content-length for the untagged body; drop it so
    // fetch works out the new length.
    const headers = new Headers(init.headers);
    headers.delete('content-length');
    return baseFetch(url, { ...init, headers, body: JSON.stringify(withNousTag(body, tag)) });
  };
}
