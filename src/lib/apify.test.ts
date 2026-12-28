import { afterEach, describe, expect, it, vi } from "vitest";
import { buildInput, getItems, normalize, xChargeCap, xSearchTerms } from "./apify.server";

describe("expanded X extraction", () => {
  it("searches recent and top replies within the requested publication", () => {
    const input = buildInput("x", "https://x.com/alessandrardlv/status/2123888236414079215", "2123888236414079215", 5000, true) as { searchTerms: string[]; maxItems: number; sort: string };
    expect(input.maxItems).toBe(5000);
    expect(input.sort).toBe("Latest + Top");
    // 13 quarter-hour slices + 21 hourly + 4 twelve-hour + 1 open tail
    expect(xSearchTerms("2123888236414079215", 4e9)).toHaveLength(39);
    expect(input.searchTerms.every((term) => term.startsWith("conversation_id:2123888236414079215 since_time:"))).toBe(true);
  });
  it("skips slices that have not happened yet for a young post", () => {
    const start = Math.floor((Number(BigInt("2123888236414079215") >> 22n) + 1288834974657) / 1000);
    const terms = xSearchTerms("2123888236414079215", start + 2 * 3600);
    // from -15 min to +2h in 15-min steps
    expect(terms).toHaveLength(10);
  });
  it("keeps the same external ID across both indexes for deduplication", () => {
    const recent = normalize("x", { id: "123", text: "Comentario" }, "456");
    const top = normalize("x", { id: "123", text: "Comentario", likeCount: 12 }, "456");
    expect(recent?.external_id).toBe("123");
    expect(top?.external_id).toBe("123");
  });
  it("excludes the original publication from the comment sample", () => {
    expect(normalize("x", { id: "456", text: "Publicación" }, "456")).toBeNull();
  });
  it("sets a spend cap that covers all 39 searches for a 1,000-comment pulse", () => {
    // 39 queries × 0.016 = 0.624 plus 1,050 items × 0.002 = 2.10, +20%
    expect(xChargeCap(39, 1000)).toBe(3.27);
  });
});

describe("complete dataset reading", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  function dataset(total: number, cap = 1000) {
    vi.stubEnv("LOVABLE_API_KEY", "test-only");
    vi.stubEnv("APIFY_API_KEY", "test-only");
    const fetcher = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      if (!parsed.pathname.endsWith("/items")) return Response.json({ data: { cleanItemCount: total } });
      const offset = Number(parsed.searchParams.get("offset"));
      const limit = Number(parsed.searchParams.get("limit"));
      return Response.json(Array.from({ length: Math.min(cap, limit, total - offset) }, (_, i) => ({ id: String(offset + i), text: "Comentario" })));
    });
    vi.stubGlobal("fetch", fetcher);
    return fetcher;
  }

  it("reads all 7,068 records rather than truncating a 1,000-target pulse to 3,000", async () => {
    const fetcher = dataset(7068);
    const ids: string[] = [];
    for await (const { items } of getItems("dataset")) ids.push(...items.map((item) => String(item["id"])));
    expect(ids).toHaveLength(7068);
    expect(new Set(ids).size).toBe(7068);
    expect(ids.at(-1)).toBe("7067");
    expect(fetcher).toHaveBeenCalledTimes(9);
  });

  it("advances by actual page size when the provider returns shorter pages", async () => {
    dataset(2100, 350);
    const offsets: number[] = [];
    for await (const { offset } of getItems("dataset")) offsets.push(offset);
    expect(offsets).toEqual([0, 350, 700, 1050, 1400, 1750]);
  });

  it("does not impose the former 10,000-record ceiling", async () => {
    dataset(10001);
    let count = 0;
    for await (const { items } of getItems("dataset")) count += items.length;
    expect(count).toBe(10001);
  });

  it("surfaces an incomplete read instead of reporting success", async () => {
    const fetcher = dataset(2000);
    fetcher.mockImplementationOnce(async () => Response.json({ data: { cleanItemCount: 2000 } }))
      .mockImplementationOnce(async () => Response.json([]));
    await expect((async () => { for await (const page of getItems("dataset")) void page; })()).rejects.toThrow("No se pudieron leer todos");
  });
});
