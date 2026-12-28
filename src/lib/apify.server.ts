import type { Platform } from "./platforms";

const GATEWAY = "https://connector-gateway.lovable.dev/apify";

function headers() {
  const lovable = process.env["LOVABLE_API_KEY"];
  const apify = process.env["APIFY_API_KEY"];
  if (!lovable) throw new Error("El motor de extracción no está configurado");
  if (!apify) throw new Error("El motor de extracción no está vinculado");
  return { Authorization: `Bearer ${lovable}`, "X-Connection-Api-Key": apify, "Content-Type": "application/json" };
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${GATEWAY}${path}`, { ...init, headers: { ...headers(), ...(init.headers ?? {}) } });
  if (!res.ok) {
    const body = await res.text();
    console.error(`Apify ${path} [${res.status}]: ${body}`);
        throw new Error(res.status === 402 ? "El motor de extracción no tiene saldo suficiente" : res.status === 429 ? "El motor de extracción está saturado, intenta en un momento" : `Error del motor de extracción (${res.status})`);
  }
  return res.json() as Promise<T>;
}

/** Specialized Actor per platform. */
export const ACTORS: Record<Platform, string> = {
  youtube: "streamers~youtube-comments-scraper",
  tiktok: "clockworks~tiktok-comments-scraper",
  instagram: "apify~instagram-comment-scraper",
  facebook: "apify~facebook-comments-scraper",
  x: "apidojo~twitter-scraper-lite",
};

export function buildInput(p: Platform, url: string, postId: string | null, max: number, replies: boolean) {
  switch (p) {
    case "youtube": return { startUrls: [{ url }], maxComments: max };
    case "tiktok": return { postURLs: [url], commentsPerPost: max, maxRepliesPerComment: replies ? 10 : 0 };
    case "instagram": return { directUrls: [url], resultsLimit: max, includeNestedComments: replies };
    case "facebook": return { startUrls: [{ url }], resultsLimit: max, includeNestedComments: replies };
    // Search both indexes: Latest alone can exhaust after a few hundred replies.
    // The actor may emit duplicates; syncExtraction deduplicates by external ID.
    case "x": return { searchTerms: xSearchTerms(postId ?? ""), maxItems: max, sort: "Latest + Top", includeSearchTerms: true, deliverMode: "perPost" };
  }
}

/** X caps each search at a few hundred results; time slices from the post's
 * snowflake timestamp recover many more replies. Slices are finest when replies
 * are densest: 15 min for the first 3h, 1h to 24h, 12h to 72h, then open.
 * Slices starting in the future are skipped (they cost a query and return nothing). */
export function xSearchTerms(postId: string, nowSec = Math.floor(Date.now() / 1000)): string[] {
  const base = `conversation_id:${postId}`;
  let start: number;
  try { start = Math.floor((Number(BigInt(postId) >> 22n) + 1288834974657) / 1000); } catch { return [base]; }
  if (!Number.isFinite(start) || start < 1.2e9) return [base];
  const H = 3600, M = 60, terms: string[] = [];
  const plan: [number, number][] = [[3 * H, 15 * M], [24 * H, H], [72 * H, 12 * H]];
  let t = start - 15 * M;
  for (const [until, step] of plan) {
    while (t < start + until) {
      if (t > nowSec) return terms.length ? terms : [base];
      terms.push(`${base} since_time:${t} until_time:${t + step}`); t += step;
    }
  }
  if (t <= nowSec) terms.push(`${base} since_time:${t}`);
  return terms;
}

/** Second pass: replies addressed to the most-replied commenters, which the
 * plain conversation search tends to omit. */
export function xThreadTerms(postId: string, authors: string[]): string[] {
  return [...new Set(authors.filter((a) => /^\w{1,15}$/.test(a)))].map((a) => `conversation_id:${postId} to:${a}`);
}

/** Spend cap for an X run: every search query plus every possible item, with margin. */
export function xChargeCap(terms: number, max: number): number {
  return Math.ceil((terms * 0.016 + (max + 50) * 0.002) * 1.2 * 100) / 100;
}

type Run = { id: string; status: string; defaultDatasetId: string; statusMessage?: string };

export async function startRun(p: Platform, input: unknown, max: number) {
  // X bills per search query on top of items; the automatic spend cap (derived
  // from maxItems) can stop a many-slice run early, so set one that covers it.
  const terms = (input as { searchTerms?: unknown[] })?.searchTerms?.length ?? 0;
  const cap = p === "x" ? `&maxTotalChargeUsd=${xChargeCap(terms, max)}` : "";
  const { data } = await call<{ data: Run }>(`/acts/${ACTORS[p]}/runs?maxItems=${max + 50}${cap}`, { method: "POST", body: JSON.stringify(input) });
  return data;
}
export async function getRun(runId: string) {
  return (await call<{ data: Run }>(`/actor-runs/${runId}`)).data;
}
/** Read a fixed snapshot in bounded pages, independent of the requested target. */
export async function* getItems(datasetId: string) {
  const { data } = await call<{ data: { cleanItemCount: number } }>(`/datasets/${datasetId}`);
  let offset = 0;
  while (offset < data.cleanItemCount) {
    const limit = Math.min(1000, data.cleanItemCount - offset);
    const items = await call<Record<string, unknown>[]>(`/datasets/${datasetId}/items?clean=true&offset=${offset}&limit=${limit}`);
    if (!items.length) throw new Error("No se pudieron leer todos los comentarios recopilados. Intenta recuperarlos de nuevo.");
    yield { items, offset };
    offset += items.length;
  }
}

export type NormalizedComment = {
  external_id: string | null; author: string | null; text: string; published_at: string | null;
  likes: number; url: string | null; is_reply: boolean; parent_external_id: string | null;
};

const pick = (o: Record<string, any>, ...keys: string[]) => {
  for (const k of keys) {
    const v = k.split(".").reduce<any>((a, s) => (a == null ? a : a[s]), o);
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return null;
};
const toDate = (v: unknown) => {
  if (v == null) return null;
  const d = typeof v === "number" ? new Date(v < 1e12 ? v * 1000 : v) : new Date(String(v));
  return isNaN(d.getTime()) ? null : d.toISOString();
};

export function normalize(p: Platform, item: Record<string, any>, sourcePostId: string | null): NormalizedComment | null {
  const text = pick(item, "text", "comment", "content", "fullText", "commentText");
  if (!text || typeof text !== "string") return null;
  const id = pick(item, "cid", "id", "commentId", "comment_id");
  let parent = pick(item, "repliesToId", "replyToCid", "parentId", "parentCommentId", "inReplyToId", "replyToId");
  let isReply = !!parent || item["type"] === "reply" || (typeof item["threadingDepth"] === "number" && item["threadingDepth"] > 0);
  if (p === "x") {
    if (String(id) === String(sourcePostId)) return null; // the original tweet itself
    isReply = true; parent = parent ?? sourcePostId;
  }
  return {
    external_id: id != null ? String(id) : null,
    author: pick(item, "author.userName", "author.name", "uniqueId", "ownerUsername", "profileName", "author", "user.uniqueId", "authorName"),
    text,
    published_at: toDate(pick(item, "createTimeISO", "createdAt", "timestamp", "date", "publishedAt", "createTime")),
    likes: Number(pick(item, "likeCount", "diggCount", "likesCount", "voteCount", "likes") ?? 0) || 0,
    url: pick(item, "commentUrl", "url", "twitterUrl"),
    is_reply: isReply,
    parent_external_id: parent != null ? String(parent) : null,
  };
}
