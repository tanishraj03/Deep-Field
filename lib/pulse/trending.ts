import { completeJSON } from "@/lib/ai/client";
import { backgroundModels } from "@/lib/ai/models";
import { NICHE_BY_ID, NICHES } from "@/lib/niches";
import type { InstagramAudio, Post, Signal, SignalsScan, SourceId } from "@/lib/types";

/**
 * What's trending off Reddit (X, Google searches, Google News, Wikipedia,
 * Bluesky, Mastodon, Instagram Reels audio) as evidence inside each niche.
 *
 * The signals scan reads those trend lists once per run. Each item is routed
 * to the niche a creator would make it for, by a model (keyword guessing
 * routed a third of them, and almost nothing from X, whose trends are
 * hashtags and names). Each niche scan then hands its trends to the model
 * alongside its Reddit, YouTube and Hacker News posts, so a trend joins the
 * conversation it belongs to, or stands as one of its own; and a topic that
 * is trending on other platforms scores higher for it.
 */

/** Sources that are trend lists, not posts with their own reaction counts. */
export const TREND_SOURCES = new Set<SourceId>(["x", "google-trends", "news", "wikipedia", "bluesky", "mastodon", "instagram"]);

/** A niche scan uses the signals only while they still describe today. */
const SIGNALS_FRESH_MS = 36 * 3_600_000;

const CLASSIFY_SYSTEM = `You route trending items to the content niche a creator in that niche would make content about them for.

Return JSON only: {"items":[{"i": index, "n": "niche id"}]}, listing only the items you place; leave out the rest.

Rules:
- Pick the single best niche id from the list. Leave an item out when no creator in any of these niches would make content about it (foreign-language trends you cannot place, fan-account birthday tags, spam, political slogans with no wider story).
- Hashtags and names count: "#AUSvNZ" is cricket, so sports; a film or actor is entertainment; a phone or AI model is tech-ai; a stock, bank or budget story is money.
- News and current affairs go to "news" unless they clearly belong to a more specific niche.
- Reels audio goes to the niche of the Reels format it is used for (outfit reveals: fashion; workouts: fitness), or "music" when the format is general.`;

function classifyUser(items: { title: string; where: string }[]): string {
  const niches = NICHES.map((n) => `${n.id}: ${n.label}, ${n.blurb}`).join("\n");
  return `Niches:\n${niches}\n\nItems (${items.length}):\n${items.map((x, i) => `[${i}] ${x.where} | ${x.title}`).join("\n")}`;
}

const audioTitle = (a: InstagramAudio) => `"${a.song}" by ${a.artist}${a.trend ? `, used for ${a.trend} Reels` : ""}`;

/**
 * Route every signal and Reels sound to a niche with a model. Keeps each
 * item's keyword guess when no model is available or it fails.
 */
export async function classifyTrends(signals: Signal[], audio: InstagramAudio[] = []): Promise<{ signals: Signal[]; audio: (InstagramAudio & { niche?: string | null })[]; model: string | null }> {
  const items = [
    ...signals.map((s) => ({ title: s.title + (s.context ? ` (${s.context.slice(0, 80)})` : ""), where: s.measure })),
    ...audio.map((a) => ({ title: audioTitle(a), where: `#${a.rank} trending Instagram Reels audio` })),
  ];
  if (!items.length) return { signals, audio, model: null };
  for (const slot of backgroundModels().slice(0, 2)) {
    try {
      const { data, model } = await completeJSON<{ items?: { i?: unknown; n?: unknown }[] }>(slot.id, CLASSIFY_SYSTEM, classifyUser(items), 6000);
      const niche = new Map<number, string>();
      for (const x of data.items ?? []) {
        const i = Number(x.i);
        if (Number.isInteger(i) && i >= 0 && i < items.length && typeof x.n === "string" && NICHE_BY_ID.has(x.n)) niche.set(i, x.n);
      }
      // An answer placing almost nothing is a failed answer, not a verdict on the trends.
      if (niche.size < items.length / 5) continue;
      // Items the model left out belong to no niche.
      return {
        signals: signals.map((s, i) => ({ ...s, niche: niche.get(i) ?? null })),
        audio: audio.map((a, j) => ({ ...a, niche: niche.get(signals.length + j) ?? null })),
        model,
      };
    } catch (e) {
      // Try the next model; the keyword guesses stand if none answers.
      console.error(`Routing trends with ${slot.id} failed:`, (e as Error).message);
    }
  }
  return { signals, audio, model: null };
}

/**
 * A niche's trends as posts for its scan. They carry no reaction counts of
 * their own (a trend list gives a position, not a count), so they never
 * inflate a topic's reaction; what they add is the evidence that the
 * conversation has reached another platform, which scores.trendBoost counts.
 */
export function trendPosts(scan: SignalsScan | null, niche: string, now = Date.now()): Post[] {
  if (!scan || now - Date.parse(scan.scannedAt) > SIGNALS_FRESH_MS) return [];
  const at = scan.scannedAt;
  const fromSignals = scan.signals
    .filter((s) => s.niche === niche)
    .map((s): Post => ({
      id: `trend:${s.id}`, source: s.source, title: s.title, url: s.url,
      community: s.measure, region: s.region, createdAt: at, measured: true,
      snippet: s.context,
    }));
  const audio = (scan.instagramAudio?.items ?? []) as (InstagramAudio & { niche?: string | null })[];
  const fromAudio = audio
    .filter((a) => a.niche === niche)
    .map((a): Post => ({
      id: `trend:igaudio:${a.rank}:${a.song.toLowerCase()}`, source: "instagram", title: audioTitle(a),
      url: scan.instagramAudio!.url, community: `#${a.rank} trending Reels audio${a.reels ? `, ${a.reels} Reels` : ""}`,
      region: "GLOBAL", createdAt: at, measured: true,
    }));
  return [...fromSignals, ...fromAudio];
}

const isTrend = (p: Post) => p.id.startsWith("trend:");

/** A top-10 position on a ranked list ("#4 trending on X in India"). */
const topTen = (p: Post) => {
  const m = /^#(\d+)\b/.exec(p.community);
  return m ? Number(m[1]) <= 10 : false;
};

const PLATFORM: Partial<Record<SourceId, string>> = {
  x: "X", "google-trends": "Google searches", news: "Google News", wikipedia: "Wikipedia",
  bluesky: "Bluesky", mastodon: "Mastodon", instagram: "Instagram Reels",
};

/**
 * How far a topic has spread beyond its threads: one entry per platform it
 * is trending on, strongest position first, for scoring and for the reason
 * shown on the card ("#4 trending on X in India").
 */
export function trendEvidence(posts: Post[]): { platforms: number; topTen: number; lines: string[] } {
  const best = new Map<SourceId, Post>();
  for (const p of posts) {
    if (!isTrend(p) || !TREND_SOURCES.has(p.source)) continue;
    const had = best.get(p.source);
    if (!had || (topTen(p) && !topTen(had))) best.set(p.source, p);
  }
  const list = [...best.values()];
  return {
    platforms: list.length,
    topTen: list.filter(topTen).length,
    // Measures that already name their platform ("#4 trending on X in India")
    // read as they are; the rest get it ("Google searches: 2000+ searches").
    lines: list.map((p) => (/trending on|Reels/.test(p.community) ? p.community : `${PLATFORM[p.source] ?? p.source}: ${p.community}`)),
  };
}

/** Heat points for trending elsewhere: 9 a platform, 4 more for a top-10 spot, at most 26. */
export function trendBoost(posts: Post[]): number {
  const e = trendEvidence(posts);
  return Math.min(26, e.platforms * 9 + e.topTen * 4);
}
