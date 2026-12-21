import { completeJSON } from "@/lib/ai/client";
import { backgroundModels } from "@/lib/ai/models";
import { NICHE_BY_ID, NICHES } from "@/lib/niches";
import type { InstagramAudio, Post, Signal, SignalsScan, SourceId, TrendLine } from "@/lib/types";
import { compact } from "@/lib/utils";

/**
 * What's trending right now, as the backbone of every niche.
 *
 * The signals scan reads the trending lists once per run: X (India and
 * worldwide, with post counts and whether each is climbing), Google searches,
 * YouTube trending (India and US), Wikipedia's most-read, Google News front
 * pages, Bluesky, Mastodon and Instagram Reels audio. A model routes each
 * item to the niche a creator would make it for. Each niche scan then hands
 * its trends to the model alongside its Reddit, YouTube and Hacker News posts,
 * so a trend joins the conversation it is about or stands as its own topic,
 * and scoring (score.ts) weighs what each platform reports.
 */

/** A niche scan uses the signals only while they still describe today. */
const SIGNALS_FRESH_MS = 36 * 3_600_000;

const CLASSIFY_SYSTEM = `You route trending items to the content niche a creator in that niche would make content about them for.

Return JSON only: {"items":[{"i": index, "n": "niche id", "t": "English name"}]}, listing only the items you place; leave out the rest. Give "t" only when the item is not already in plain English: a short English name for what it is ("#मोदी_सरकार" → "Modi government"; "#AUSvsNZ" needs none).

Rules:
- Pick the single best niche id from the list. Leave an item out when no creator in any of these niches would make content about it (foreign-language trends you cannot place, fan-account birthday tags, spam, political slogans with no wider story).
- Hashtags and names count: "#AUSvNZ" is cricket, so sports; a film or actor is entertainment; a phone or AI model is tech-ai; a stock, bank or budget story is money.
- News and current affairs go to "news" unless they clearly belong to a more specific niche. Politics, elections, courts, crime and government always go to "news", never to careers, money or life, unless the story is plainly about jobs, markets or relationships.
- Concerts, tours and music festivals go to "music"; film and OTT releases, premieres and award shows to "entertainment"; matches and tournaments to "sports"; product launches to "tech-ai" or "auto".
- Videos go to the niche of what the video is about (a film trailer: entertainment; a match highlight: sports; a song: music; a vlog: life).
- Reels audio goes to the niche of the Reels format it is used for (outfit reveals: fashion; workouts: fitness), or "music" when the format is general.`;

function classifyUser(items: { title: string; where: string }[]): string {
  const niches = NICHES.map((n) => `${n.id}: ${n.label}, ${n.blurb}`).join("\n");
  return `Niches:\n${niches}\n\nItems (${items.length}):\n${items.map((x, i) => `[${i}] ${x.where} | ${x.title}`).join("\n")}`;
}

const audioTitle = (a: InstagramAudio) => `"${a.song}" by ${a.artist}${a.trend ? `, used for ${a.trend} Reels` : ""}`;

type RoutedAudio = InstagramAudio & { niche?: string | null };

/**
 * YouTube files every video under a category, so trending videos need no
 * model: the niches' own categories, plus the few no niche claims.
 */
const VIDEO_NICHE = new Map<string, string>([
  ...NICHES.filter((n) => n.youtubeCategory).map((n) => [n.youtubeCategory!, n.id] as [string, string]),
  ["1", "entertainment"], ["27", "education"], ["19", "travel"], ["15", "life"], ["29", "news"],
]);

/** How much of a text's letters are Latin script: 1 for English, 0 for Japanese or Hindi. */
export function latinShare(text: string): number {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (!letters.length) return 1;
  return letters.filter((c) => /\p{Script=Latin}/u.test(c)).length / letters.length;
}

/** Items per model request: small enough for the free tiers' request limits. */
const BATCH = 80;
/** Routing stops here and leaves the rest to keywords, so the signals step stays inside its time budget. */
const ROUTING_BUDGET_MS = 120_000;

/**
 * Route every signal and Reels sound to a niche with a model, in batches,
 * trying each available model in turn; anything not routed keeps its
 * keyword guess. Trending videos go by YouTube's own category.
 */
export async function classifyTrends(signals: Signal[], audio: InstagramAudio[] = [], videos: Post[] = []): Promise<{
  signals: Signal[]; audio: RoutedAudio[]; videos: { post: Post; niche: string | null }[]; model: string | null;
}> {
  const routedVideos = videos.map((post) => ({ post, niche: (post.category && VIDEO_NICHE.get(post.category)) || null }));
  // Worldwide trends in another script (Japanese, Korean, Thai, Arabic…) are
  // another country's trends; India's, in Hindi or any Indian script, stay
  // and get an English name.
  signals = signals.filter((s) => s.region === "IN" || latinShare(s.title) >= 0.5);
  const items = [
    ...signals.map((s) => ({ title: s.title + (s.context ? ` (${s.context.slice(0, 80)})` : ""), where: s.measure })),
    ...audio.map((a) => ({ title: audioTitle(a), where: `#${a.rank} trending Instagram Reels audio` })),
  ];
  const niche = new Map<number, string>();
  const english = new Map<number, string>();
  const done = new Set<number>();
  let model: string | null = null;
  const started = Date.now();
  const slots = backgroundModels();
  for (let b = 0; b < items.length; b += BATCH) {
    const batch = items.slice(b, b + BATCH);
    for (const slot of slots) {
      if (Date.now() - started > ROUTING_BUDGET_MS) break;
      try {
        const r = await completeJSON<{ items?: { i?: unknown; n?: unknown; t?: unknown }[] }>(slot.id, CLASSIFY_SYSTEM, classifyUser(batch), 3500);
        let placed = 0;
        for (const x of r.data.items ?? []) {
          const i = Number(x.i);
          if (Number.isInteger(i) && i >= 0 && i < batch.length && typeof x.n === "string" && NICHE_BY_ID.has(x.n)) {
            niche.set(b + i, x.n);
            if (typeof x.t === "string" && x.t.trim()) english.set(b + i, x.t.trim().slice(0, 90));
            placed++;
          }
        }
        // An answer placing almost nothing is a failed answer, not a verdict on the trends.
        if (placed < batch.length / 5) continue;
        for (let i = 0; i < batch.length; i++) done.add(b + i);
        model ??= r.model;
        break;
      } catch (e) {
        console.error(`Routing trends with ${slot.id} failed:`, (e as Error).message);
      }
    }
  }
  // A routed batch's leftovers belong to no niche; an unrouted batch keeps its keyword guesses.
  const pick = (i: number, guess: string | null | undefined) => (done.has(i) ? niche.get(i) ?? null : guess ?? null);
  const a0 = signals.length;
  return {
    // An English name replaces a non-English title; the original goes in the context.
    signals: signals.map((s, i) => {
      const t = english.get(i);
      return t && latinShare(s.title) < 0.5 ? { ...s, niche: pick(i, s.niche), title: t, context: s.title } : { ...s, niche: pick(i, s.niche) };
    }),
    audio: audio.map((a, j) => ({ ...a, niche: pick(a0 + j, null) })),
    videos: routedVideos,
    model,
  };
}

/**
 * A niche's trends as posts for its scan. List entries (X, searches,
 * Wikipedia, news, Bluesky, Reels audio) carry no reaction counts of their
 * own, so they never inflate a topic's reaction; trending videos are real
 * posts with YouTube's counts. Each carries its place on the list (trend).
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
      trend: { label: s.measure, rank: rankOf(s.measure), volume: s.volume, rising: s.rising, hoursOn: s.hoursOn },
    }));
  const audio = (scan.instagramAudio?.items ?? []) as RoutedAudio[];
  const fromAudio = audio
    .filter((a) => a.niche === niche)
    .map((a): Post => {
      const label = `#${a.rank} trending Reels audio${a.reels ? `, ${a.reels} Reels` : ""}`;
      return {
        id: `trend:igaudio:${a.rank}:${a.song.toLowerCase()}`, source: "instagram", title: audioTitle(a),
        url: scan.instagramAudio!.url, community: label, region: "GLOBAL", createdAt: at, measured: true,
        trend: { label, rank: a.rank },
      };
    });
  const fromVideos = (scan.videos ?? []).filter((v) => v.niche === niche).map((v) => v.post);
  return [...fromSignals, ...fromAudio, ...fromVideos];
}

/** "#4 trending on X…" → 4. */
function rankOf(label: string): number | undefined {
  const m = /^#(\d+)\b/.exec(label);
  return m ? Number(m[1]) : undefined;
}

/** Sources whose posts are trending-list entries rather than read posts. */
export const LIST_SOURCES = new Set<SourceId>(["x", "google-trends", "news", "wikipedia", "bluesky", "mastodon", "instagram"]);

/**
 * Every platform a topic is trending on, one line each with the platform's
 * own numbers, strongest first. YouTube's line sums its trending videos;
 * the others take their best placed entry.
 */
export function trendLines(posts: Post[]): TrendLine[] {
  const best = new Map<string, Post>();
  const videos = posts.filter((p) => p.source === "youtube" && p.trend);
  for (const p of posts) {
    if (!p.trend || p.source === "youtube") continue;
    const key = `${p.source}:${p.region}`;
    const had = best.get(key);
    if (!had || weightOf(p) > weightOf(had)) best.set(key, p);
  }
  const lines: TrendLine[] = [...best.values()].map((p) => ({ source: p.source, region: p.region, label: lineLabel(p), weight: weightOf(p) }));
  for (const region of ["IN", "GLOBAL"] as const) {
    const vs = videos.filter((v) => v.region === region);
    if (!vs.length) continue;
    const views = vs.reduce((a, v) => a + (v.views ?? 0), 0);
    const top = Math.min(...vs.map((v) => v.trend!.rank ?? 99));
    lines.push({
      source: "youtube", region,
      label: `${vs.length} trending YouTube ${vs.length === 1 ? "video" : "videos"} ${region === "IN" ? "in India" : "in the US"} (best #${top}), ${compact(views)} views`,
      weight: views / 10 + (100 - top) * 1000,
    });
  }
  return lines.sort((a, b) => b.weight - a.weight);
}

const PLATFORM: Partial<Record<SourceId, string>> = {
  "google-trends": "Google", news: "Google News", wikipedia: "Wikipedia", mastodon: "Mastodon",
};

function lineLabel(p: Post): string {
  const l = p.trend!.label;
  const where = p.region === "IN" ? " in India" : "";
  if (p.source === "google-trends") return `${l} on Google${p.region === "IN" ? " in India" : " in the US"}`;
  if (p.source === "wikipedia") return `Wikipedia: ${l}${where}`;
  if (p.source === "news") return `Google News${p.region === "IN" ? " India" : ""}: ${l}`;
  if (/trending on|Reels/.test(l)) return l;
  return `${PLATFORM[p.source] ?? p.source}: ${l}`;
}

/** A comparable strength for one list entry: its count when there is one, else its rank. */
function weightOf(p: Post): number {
  const t = p.trend!;
  return (t.volume ?? 0) + (t.rank ? (100 - t.rank) * 1000 : 0);
}
