import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { ANALYSIS_STALL_MS, ANALYSIS_STALLED_MESSAGE, CLASSIFY_BATCH, isAnalysisStalled } from "./analysis-lifecycle";

const platform = z.enum(["instagram", "tiktok", "youtube", "facebook", "x"]);
const chk = (r: { error: { message: string } | null }) => { if (r.error) throw new Error(r.error.message); };
const db = async () => (await import("@/integrations/supabase/client.server")).supabaseAdmin;
const must = <T,>(r: { data: T; error: { message: string } | null }): NonNullable<T> => {
  if (r.error) throw new Error(r.error.message);
  if (r.data == null) throw new Error("No encontrado");
  return r.data as NonNullable<T>;
};

export const listStudies = createServerFn({ method: "GET" }).handler(async () => {
  const s = await db();
  return must(await s.from("studies").select("*, sources(id, platform, status, comment_count), analyses(status, created_at, headline:result->>headline, sentiment:result->sentiment)").order("created_at", { ascending: false }));
});

export const getStudy = createServerFn({ method: "GET" })
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data }) => {
    const s = await db();
    const r = await s.from("studies").select("*, sources(*)").eq("id", data.id).order("created_at", { referencedTable: "sources" }).maybeSingle();
    if (r.error) throw new Error(r.error.message);
    return r.data;
  });

export const createStudy = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ title: z.string().min(1).max(200), topic: z.string().max(200), client: z.string().max(200).nullable(), stance_target: z.string().max(300).nullable().optional(), kind: z.enum(["quick", "deep"]) }).parse(d))
  .handler(async ({ data }) => {
    const s = await db();
    return must(await s.from("studies").insert({ ...data, stance_target: data.stance_target?.trim() || null }).select("id").single());
  });

export const updateStudy = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ id: z.string().uuid(), stance_target: z.string().max(300).nullable() }).parse(d))
  .handler(async ({ data }) => { chk(await (await db()).from("studies").update({ stance_target: data.stance_target?.trim() || null }).eq("id", data.id)); return { ok: true }; });

export const deleteStudy = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data }) => { chk(await (await db()).from("studies").delete().eq("id", data.id)); return { ok: true }; });

const srcItem = z.object({ url: z.string().url(), platform, postId: z.string().nullable() });

export const addSources = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ studyId: z.string().uuid(), items: z.array(srcItem).max(100), ready: z.boolean().optional(), maxComments: z.number().int().optional() }).parse(d))
  .handler(async ({ data }) => {
    const s = await db();
    const rows = data.items.map((i) => ({ study_id: data.studyId, url: i.url, platform: i.platform, post_id: i.postId, status: data.ready ? "lista" : "pendiente", max_comments: data.maxComments ?? 2500 }));
    chk(await s.from("sources").upsert(rows, { onConflict: "study_id,url", ignoreDuplicates: true }));
    await s.from("studies").update({ updated_at: new Date().toISOString() }).eq("id", data.studyId);
    return { ok: true };
  });

export const createQuickPulse = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ items: z.array(srcItem).min(1).max(2) }).parse(d))
  .handler(async ({ data }) => {
    const s = await db();
    const title = `Pulso · ${new Date().toLocaleString("es-MX", { timeZone: "America/Mexico_City", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`;
    const st = must(await s.from("studies").insert({ kind: "quick", title, topic: "" }).select("id").single());
    chk(await s.from("sources").insert(data.items.map((i) => ({ study_id: st.id, url: i.url, platform: i.platform, post_id: i.postId, status: "lista", max_comments: 1000 }))));
    return st;
  });

export const updateSource = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ id: z.string().uuid(), patch: z.object({ status: z.enum(["pendiente", "lista"]).optional(), max_comments: z.number().int().min(10).max(10000).optional(), include_replies: z.boolean().optional() }) }).parse(d))
  .handler(async ({ data }) => { chk(await (await db()).from("sources").update(Object.fromEntries(Object.entries(data.patch).filter(([, v]) => v !== undefined)) as { status?: string; max_comments?: number; include_replies?: boolean }).eq("id", data.id)); return { ok: true }; });

export const removeSource = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data }) => { chk(await (await db()).from("sources").delete().eq("id", data.id)); return { ok: true }; });

/* ---------- Extraction ---------- */

export const startExtraction = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ sourceIds: z.array(z.string().uuid()).min(1).max(50) }).parse(d))
  .handler(async ({ data }) => {
    const { buildInput, startRun } = await import("./apify.server");
    const s = await db();
    const sources = must(await s.from("sources").select("*").in("id", data.sourceIds));
    const results: { id: string; ok: boolean; error?: string }[] = [];
    for (const src of sources) {
      if (src.status === "iniciando" || src.status === "extrayendo") { results.push({ id: src.id, ok: true }); continue; }
      try {
        if (src.platform === "x" && !src.post_id) throw new Error("No se pudo leer el ID del post de X");
        await s.from("sources").update({ status: "iniciando", extra_pass: false, rechecked: false, recheck_at: null, error: null, started_at: new Date().toISOString(), finished_at: null }).eq("id", src.id);
        const run = await startRun(src.platform as never, buildInput(src.platform as never, src.url, src.post_id, src.max_comments, src.include_replies), src.max_comments);
        await s.from("sources").update({ status: "extrayendo", apify_run_id: run.id, apify_dataset_id: run.defaultDatasetId }).eq("id", src.id);
        results.push({ id: src.id, ok: true });
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Error desconocido";
        await s.from("sources").update({ status: "error", error: msg }).eq("id", src.id);
        results.push({ id: src.id, ok: false, error: msg });
      }
    }
    return results;
  });

/** Ingests available dataset snapshots while running, then finalizes on success. */
export const syncExtraction = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ sourceId: z.string().uuid(), recover: z.boolean().optional() }).parse(d))
  .handler(async ({ data }) => syncSource(data.sourceId, data.recover));

/** Plain implementation shared by the page poll and the scheduled job. */
export async function syncSource(sourceId: string, recover = false) {
    const data = { sourceId };
    const { getRun, getItems, normalize } = await import("./apify.server");
    const s = await db();
    const src = must(await s.from("sources").select("*").eq("id", data.sourceId).single());
    const recovering = recover && src.status === "extraida";
    if (!src.apify_run_id || (!recovering && src.status !== "extrayendo" && src.status !== "iniciando")) return { status: src.status, apifyStatus: null };
    const run = await getRun(src.apify_run_id);
    const active = ["READY", "RUNNING", "TIMING-OUT", "ABORTING"].includes(run.status);
    if (!active && run.status !== "SUCCEEDED") {
      const err = `La extracción terminó con estado ${run.status}${run.statusMessage ? `: ${run.statusMessage}` : ""}`;
      await s.from("sources").update({ status: "error", error: err, finished_at: new Date().toISOString() }).eq("id", src.id);
      return { status: "error", apifyStatus: run.status };
    }
    let read = 0, valid = 0, ingested = 0;
    for await (const { items, offset } of getItems(run.defaultDatasetId)) {
      read += items.length;
      const seen = new Set<string>();
      const rows = items.flatMap((it, i) => {
      const n = normalize(src.platform as never, it, src.post_id);
      if (!n || (!src.include_replies && n.is_reply)) return [];
      const ext = n.external_id ?? `idx-${offset + i}`;
      if (seen.has(ext)) return [];
      seen.add(ext);
      return [{ ...n, external_id: ext, source_id: src.id, raw: it as never }];
    });
      valid += rows.length;
      // The unique constraint deduplicates across pages and repeated snapshots.
      for (let i = 0; i < rows.length; i += 500) {
        const inserted = must(await s.from("comments").upsert(rows.slice(i, i + 500), { onConflict: "source_id,external_id", ignoreDuplicates: true }).select("id"));
        ingested += inserted.length;
      }
    }
    const countResult = await s.from("comments").select("id", { count: "exact", head: true }).eq("source_id", src.id);
    chk(countResult);
    const count = countResult.count ?? 0;
    if (recovering) {
      chk(await s.from("sources").update({ comment_count: count }).eq("id", src.id).eq("apify_run_id", run.id));
      return { status: src.status, apifyStatus: run.status, ingested, collected: count };
    }
    if (active) {
      chk(await s.from("sources").update({ comment_count: count }).eq("id", src.id).eq("apify_run_id", run.id));
      return { status: "extrayendo", apifyStatus: run.status, ingested, collected: count, message: run.statusMessage ?? null };
    }
    // Quick Pulse on X: one extra pass into the threads with the most replies.
    if (src.platform === "x" && !src.extra_pass && src.post_id && run.status === "SUCCEEDED") {
      const study = await s.from("studies").select("kind").eq("id", src.study_id).single();
      if (study.data?.kind === "quick") {
        const top = await s.from("comments").select("author, raw").eq("source_id", src.id).limit(5000);
        const authors = (top.data ?? [])
          .map((c) => ({ a: (c.raw as any)?.author?.userName ?? c.author, n: Number((c.raw as any)?.replyCount ?? 0) }))
          .filter((c) => c.n > 0 && typeof c.a === "string").sort((x, y) => y.n - x.n).slice(0, 25).map((c) => c.a as string);
        const { xThreadTerms, startRun } = await import("./apify.server");
        const terms = xThreadTerms(src.post_id, authors);
        if (terms.length) {
          try {
            const next = await startRun("x", { searchTerms: terms, maxItems: src.max_comments, sort: "Latest + Top", includeSearchTerms: true, deliverMode: "perPost" }, src.max_comments);
            chk(await s.from("sources").update({ extra_pass: true, comment_count: count, apify_run_id: next.id, apify_dataset_id: next.defaultDatasetId }).eq("id", src.id).eq("apify_run_id", run.id));
            return { status: "extrayendo", apifyStatus: "RUNNING", ingested, collected: count, message: null };
          } catch (e) { console.error("X thread pass failed", e); }
        }
      }
    }
    const fin = valid === 0 && read > 0 ? { status: "error", error: "La fuente devolvió datos, pero ninguno parece un comentario" } : { status: "extraida", error: null };
    // X: schedule one later re-extraction; only new IDs get stored.
    const recheck = src.platform === "x" && !src.rechecked && fin.status === "extraida" ? { recheck_at: new Date(Date.now() + X_RECHECK_HOURS * 3600_000).toISOString() } : {};
    chk(await s.from("sources").update({ ...fin, ...recheck, comment_count: count, finished_at: new Date().toISOString() }).eq("id", src.id).eq("apify_run_id", run.id));
    return { status: fin.status, apifyStatus: run.status, ingested, collected: count };
}

export const X_RECHECK_HOURS = 4;

/** Scheduled job: starts due X re-extractions and advances running ones. */
export async function processRechecks() {
  const { buildInput, startRun } = await import("./apify.server");
  const s = await db();
  const due = must(await s.from("sources").select("*").eq("platform", "x").eq("status", "extraida").eq("rechecked", false).lte("recheck_at", new Date().toISOString()).limit(10));
  let started = 0;
  for (const src of due) {
    if (!src.post_id) continue;
    try {
      const run = await startRun("x", buildInput("x", src.url, src.post_id, src.max_comments, src.include_replies), src.max_comments);
      chk(await s.from("sources").update({ status: "extrayendo", rechecked: true, extra_pass: true, apify_run_id: run.id, apify_dataset_id: run.defaultDatasetId, finished_at: null }).eq("id", src.id).eq("status", "extraida"));
      started++;
    } catch (e) { console.error("X recheck failed", src.id, e); }
  }
  const running = must(await s.from("sources").select("id").eq("rechecked", true).in("status", ["extrayendo", "iniciando"]).limit(20));
  for (const r of running) { try { await syncSource(r.id); } catch (e) { console.error("recheck sync failed", r.id, e); } }
  return { started, synced: running.length };
}

export const listComments = createServerFn({ method: "GET" })
  .inputValidator((d) => z.object({ studyId: z.string().uuid(), sourceId: z.string().uuid().nullable(), limit: z.number().int().max(500).default(100), offset: z.number().int().min(0).default(0) }).parse(d))
  .handler(async ({ data }) => {
    const s = await db();
    let q = s.from("comments").select("id, source_id, author, text, published_at, likes, url, is_reply, sources!inner(study_id, platform)", { count: "exact" })
      .eq("sources.study_id", data.studyId).order("likes", { ascending: false }).order("id").range(data.offset, data.offset + data.limit - 1);
    if (data.sourceId) q = q.eq("source_id", data.sourceId);
    const r = await q;
    if (r.error) throw new Error(r.error.message);
    return { rows: r.data, total: r.count ?? 0 };
  });

export const exportComments = createServerFn({ method: "GET" })
  .inputValidator((d) => z.object({ studyId: z.string().uuid() }).parse(d))
  .handler(async ({ data }) => {
    const s = await db();
    const rows: { author: string | null; text: string; published_at: string | null; likes: number; url: string | null; is_reply: boolean; external_id: string | null; sources: { platform: string; url: string } }[] = [];
    for (let from = 0; from < 50000; from += 1000) {
      const r = await s.from("comments").select("author, text, published_at, likes, url, is_reply, external_id, sources!inner(study_id, platform, url)")
        .eq("sources.study_id", data.studyId).order("likes", { ascending: false }).order("id").range(from, from + 999);
      if (r.error) throw new Error(r.error.message);
      rows.push(...(r.data as unknown as typeof rows));
      if (r.data.length < 1000) break;
    }
    return rows;
  });

/* ---------- AI analysis ---------- */


const ANALYSIS_COLS = "id, study_id, status, model, comment_count, result, error, created_at, finished_at, stage, batches_total, batches_done, progress_at";
export const getLatestAnalysis = createServerFn({ method: "GET" })
  .inputValidator((d) => z.object({ studyId: z.string().uuid() }).parse(d))
  .handler(async ({ data }) => {
    const s = await db();
    const r = await s.from("analyses").select(ANALYSIS_COLS).eq("study_id", data.studyId).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (r.error) throw new Error(r.error.message);
    if (r.data?.status === "procesando" && isAnalysisStalled(r.data.progress_at)) {
      const expired = await s.from("analyses").update({ status: "error", error: ANALYSIS_STALLED_MESSAGE, finished_at: new Date().toISOString() }).eq("id", r.data.id).eq("status", "procesando").select(ANALYSIS_COLS).maybeSingle();
      if (expired.error) throw new Error(expired.error.message);
      if (expired.data) return expired.data;
      return must(await s.from("analyses").select(ANALYSIS_COLS).eq("id", r.data.id).single());
    }
    return r.data;
  });

/** Comments classified per analysis: Quick Pulse stays fast, Deep Dive gets a larger sample. */
export const CLASSIFY_MAX = { quick: 2000, deep: 5000 } as const;

/** Creates the analysis with a reproducible sample and returns immediately; the processor does the rest. */
export const analyzeStudy = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ studyId: z.string().uuid() }).parse(d))
  .handler(async ({ data }) => {
    const { ANALYSIS_MODEL } = await import("./ai/analysis.server");
    const { stratified } = await import("./analysis-processor.server");
    const s = await db();
    chk(await s.from("analyses").update({ status: "error", error: ANALYSIS_STALLED_MESSAGE, finished_at: new Date().toISOString() }).eq("study_id", data.studyId).eq("status", "procesando").lt("progress_at", new Date(Date.now() - ANALYSIS_STALL_MS).toISOString()));
    const busy = await s.from("analyses").select("id").eq("study_id", data.studyId).eq("status", "procesando").limit(1);
    if (busy.error) throw new Error(busy.error.message);
    if (busy.data?.length) throw new Error("Ya hay un análisis en curso para este estudio.");
    const all: { id: string; likes: number; platform: string }[] = [];
    for (let from = 0; from < 50000; from += 1000) {
      const r = await s.from("comments").select("id, likes, sources!inner(study_id, platform)").eq("sources.study_id", data.studyId).order("likes", { ascending: false }).order("id").range(from, from + 999);
      if (r.error) throw new Error(r.error.message);
      all.push(...r.data.map((c) => ({ id: c.id, likes: c.likes, platform: c.sources.platform })));
      if (r.data.length < 1000) break;
    }
    const kind = (await s.from("studies").select("kind").eq("id", data.studyId).single()).data?.kind === "quick" ? "quick" : "deep";
    if (all.length < 5) throw new Error("Se necesitan al menos 5 comentarios extraídos para analizar.");
    const sample = stratified(all, CLASSIFY_MAX[kind]).map((c) => c.id);
    return must(await s.from("analyses").insert({ study_id: data.studyId, model: ANALYSIS_MODEL, comment_count: sample.length, stage: "muestreo", sample, batches_total: Math.ceil(sample.length / CLASSIFY_BATCH) }).select("id").single());
  });

/** Advances one analysis by one stage or block of batches (< 60 s). Called by the open page; the scheduled job covers the rest. */
export const advanceAnalysis = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ analysisId: z.string().uuid() }).parse(d))
  .handler(async ({ data }) => {
    const { processAnalyses } = await import("./analysis-processor.server");
    return processAnalyses(data.analysisId);
  });
