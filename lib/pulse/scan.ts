import { backgroundModels } from "@/lib/ai/models";
import { applyLearning, learningOrNull } from "@/lib/feedback";
import { NICHE_BY_ID, NICHES, type Niche, type RegionCode } from "@/lib/niches";
import * as arctic from "@/lib/sources/arctic";
import * as creatordb from "@/lib/sources/creatordb";
import * as kworb from "@/lib/sources/kworb";
import * as gnews from "@/lib/sources/googlenews";
import * as hn from "@/lib/sources/hackernews";
import { errMessage } from "@/lib/sources/http";
import * as reddit from "@/lib/sources/reddit";
import * as social from "@/lib/sources/social";
import * as trends from "@/lib/sources/trends";
import * as wiki from "@/lib/sources/wikipedia";
import * as xtrends from "@/lib/sources/xtrends";
import * as yt from "@/lib/sources/youtube";
import { store } from "@/lib/store";
import { approvedCommunities, withApproved } from "@/lib/suggestions";
import type { CommunityVolume, NicheScan, Post, Signal, SignalsScan, SourceRun, Topic, WebMentions } from "@/lib/types";
import { pool, shortQuery, terms } from "@/lib/utils";
import { attachLeftovers, clusterByRules, clusterWithAI, keepStrongTrends, type Draft } from "./cluster";
import { buildTopics, fadeWithAge, rankCalls, recencyWeight, rescore } from "./score";
import { classifyTrends, trendPosts } from "./trending";
import { buildCreators } from "./creators";
import { translateTopics } from "./translate";

export const scanKey = (niche: string) => `scan:${niche}`;
export const summaryKey = (niche: string) => `summary:${niche}`;
export const SIGNALS_KEY = "signals";

/** Bump when scoring changes, so stored summaries are re-scored from their full scans. */
const SCORE_VERSION = 11;

/**
 * A scan cut down to what the Pulse board shows, no posts, angles or
 * questions, and scored once at write time. Full scans run to megabytes
 * across twenty niches; summaries keep the board quick to load.
 */
export function summarize(scan: NicheScan): NicheScan {
  const scored = rescore(scan);
  return {
    ...scored,
    posts: [],
    communities: scored.communities.map((c) => ({ ...c, daily: [] })),
    topics: scored.topics.map((t) => ({ ...t, angles: [], questions: [], whyNow: "", postIds: [] })),
    scoreVersion: SCORE_VERSION,
  };
}

/* Short in-process caches: pages render on every request, scans change every few minutes. */
const CACHE_MS = 20_000;
let summariesCache: { at: number; value: Pulse } | null = null;
let fullCache: { at: number; value: Pulse } | null = null;
function invalidate() { summariesCache = null; fullCache = null; }

/** Posts sent to the model per niche. Enough to see patterns, small enough to be fast. */
const CLUSTER_LIMIT = 220;

/**
 * Which posts the model sees first. Reaction is recency-weighted, like heat,
 * so this week's fresh threads compete with last week's megathreads rather
 * than being crowded out by them.
 */
function rank(p: Post): number {
  const hot = p.hotRank ? 60 / (1 + p.hotRank / 10) : 0;
  const fresh = !p.measured ? 4 : 0;
  return reddit.engagement(p) * recencyWeight(p, Date.now()) + hot + fresh;
}

/**
 * Recurring threads, daily questions, weekly megathreads, promo threads , 
 * collect huge comment counts without being a conversation about anything.
 * Left in, they top every niche.
 */
export const RECURRING = /\b(daily|weekly|monthly)\b.*\b(thread|megathread)\b|\bmega ?thread\b|simple questions|promotional content|self[- ]promo|\b(rate|moronic) monday\b|what are you (reading|watching|listening)/i;

const GENERIC_HEADLINE = new Set([
  "new", "album", "albums", "release", "releases", "released", "single", "song", "songs", "track", "music", "video", "official",
  "tour", "tours", "concert", "concerts", "festival", "show", "shows", "live", "date", "dates", "announce", "announces", "announced",
  "first", "year", "years", "2026", "2027", "india", "indian", "world", "global", "launch", "launches", "trailer", "film", "movie",
  "season", "episode", "series", "week", "today", "day", "news", "update", "updates", "price", "review", "watch", "best", "top",
]);

/**
 * Articles ordered by how widely their story is covered: how many other
 * outlets ran a headline sharing two of its distinctive words, then newest.
 * Six outlets on one concert beat one outlet's listicle, however recent.
 */
export function byCoverage(list: Post[]): Post[] {
  // Names (people, places, events) identify a story; "new album release" doesn't.
  const names = (title: string) => new Set(
    title.split(/[^\p{L}\p{N}'’]+/u).slice(1).filter((w) => /^\p{Lu}/u.test(w) && w.length > 2).map((w) => w.toLowerCase().replace(/['’]s$/, "")),
  );
  const words = list.map((p) => new Set([...terms(p.title)].filter((x) => names(p.title).has(x))));
  const df = new Map<string, number>();
  for (const w of words) for (const x of w) df.set(x, (df.get(x) ?? 0) + 1);
  // Headline words that name no particular story, and words in nearly every result.
  const rare = (x: string) => !GENERIC_HEADLINE.has(x) && (df.get(x) ?? 0) <= Math.max(4, list.length * 0.4);
  const coverage = list.map((p, i) => {
    const mine = [...words[i]].filter(rare);
    const outlets = new Set<string>();
    list.forEach((q, j) => { if (j !== i && q.community !== p.community && mine.filter((x) => words[j].has(x)).length >= 2) outlets.add(q.community); });
    return outlets.size;
  });
  return list.map((p, i) => ({ p, c: coverage[i] }))
    .sort((a, b) => b.c - a.c || Date.parse(b.p.createdAt ?? "") - Date.parse(a.p.createdAt ?? ""))
    .map((x) => x.p);
}

/** For models with small request limits: the 25 strongest trends, 30 strongest posts and the 25 most-covered articles. */
function compactForSmallModels(selected: Post[]): Post[] {
  const strength = (p: Post) => (p.trend?.volume ?? 0) + (p.trend?.rank ? (100 - p.trend.rank) * 1000 : 0);
  const trends = selected.filter((p) => p.trend).sort((a, b) => strength(b) - strength(a)).slice(0, 25);
  const rest = selected.filter((p) => !p.trend && !p.id.startsWith("gn:")).slice(0, 30);
  const articles = selected.filter((p) => p.id.startsWith("gn:")).slice(0, 25);
  return [...rest, ...trends, ...articles];
}

/** Keep the strongest posts, without letting one region crowd out the other. */
function selectForClustering(posts: Post[]): Post[] {
  const sorted = posts.filter((p) => !RECURRING.test(p.title)).sort((a, b) => rank(b) - rank(a));
  const half = CLUSTER_LIMIT / 2;
  const IN = sorted.filter((p) => p.region === "IN");
  const GL = sorted.filter((p) => p.region === "GLOBAL");
  const pick = [...IN.slice(0, half), ...GL.slice(0, half)];
  const spare = CLUSTER_LIMIT - pick.length;
  const extra = sorted.filter((p) => !pick.includes(p)).slice(0, Math.max(0, spare));
  return [...pick, ...extra].sort((a, b) => rank(b) - rank(a));
}

async function readVolume(niche: Niche, previous: NicheScan | null) {
  const subs = (["IN", "GLOBAL"] as RegionCode[]).flatMap((r) => niche.subreddits[r].map((s) => ({ s, r })));
  const fresh = previous?.volumeAt && Date.now() - Date.parse(previous.volumeAt) < 20 * 3_600_000;
  const sameSubs = previous && previous.communities.length === subs.length &&
    previous.communities.some((c) => c.daily.length > 0);
  if (fresh && sameSubs) return { communities: previous!.communities, volumeAt: previous!.volumeAt, reused: true };

  const communities = await pool(subs, 8, async ({ s, r }): Promise<CommunityVolume> => {
    const daily = await arctic.dailyPosts(s, 14).catch(() => []);
    return {
      name: `r/${s}`, region: r,
      daily: daily.map((d) => d.value),
      postsWeek: daily.slice(-7).reduce((a, d) => a + d.value, 0),
    };
  });
  // A failed read comes back empty. Don't stamp it as fresh, or a zero would
  // be shown, and reused, for a day; leave it to be retried next scan.
  const read = communities.filter((c) => c.daily.length).length;
  return { communities, volumeAt: read >= subs.length / 2 ? new Date().toISOString() : null, reused: false };
}

function dailyVolumeOf(communities: CommunityVolume[]) {
  const days = Math.max(0, ...communities.map((c) => c.daily.length));
  const out: NicheScan["dailyVolume"] = [];
  for (let i = 0; i < days; i++) {
    const date = new Date(Date.now() - (days - i) * 86_400_000).toISOString().slice(0, 10);
    const row = { date, IN: 0, GLOBAL: 0 };
    for (const c of communities) {
      // Series end on the same day; align from the right.
      const v = c.daily[c.daily.length - (days - i)];
      if (v !== undefined) row[c.region] += v;
    }
    out.push(row);
  }
  return out;
}

export async function scanNiche(nicheId: string, opts: { ai?: boolean } = {}): Promise<NicheScan> {
  const listed = NICHE_BY_ID.get(nicheId);
  if (!listed) throw new Error(`Unknown niche "${nicheId}"`);
  // Plus any communities people suggested and the admin approved (lib/suggestions.ts).
  const niche = withApproved(listed, await approvedCommunities().catch(() => ({})));
  const previous = (await store.get<NicheScan>(scanKey(nicheId)))?.value ?? null;
  const t0 = Date.now();
  const lap = (label: string) => { if (process.env.SCAN_DEBUG) console.log(`    ${label} +${((Date.now() - t0) / 1000).toFixed(1)}s`); };
  const sources: SourceRun[] = [];
  const posts = new Map<string, Post>();
  const add = (list: Post[]) => list.forEach((p) => { if (p.title && !posts.has(p.id)) posts.set(p.id, p); });

  // 1. Reddit communities: the core read in depth, the long tail lightly.
  // The archive limiter paces the requests, so the pool can run wide.
  const core = new Set([...niche.core.IN, ...niche.core.GLOBAL]);
  const subs = (["IN", "GLOBAL"] as RegionCode[]).flatMap((r) => niche.subreddits[r].map((s) => ({ s, r, tier: core.has(s) ? "core" as const : "tail" as const })));
  const failures: string[] = [];
  let via = "archive";
  const reads = await pool(subs, 8, async ({ s, r, tier }) => {
    try {
      const read = await reddit.readCommunity(s, r, tier);
      via = read.via;
      return read;
    } catch (e) {
      failures.push(`r/${s}: ${errMessage(e)}`);
      return null;
    }
  });
  reads.forEach((r) => r && add(r.posts));
  let postsRead = reads.reduce((a, r) => a + (r?.read ?? 0), 0);
  sources.push({
    source: via === "reddit-api" ? "Reddit API" : "Reddit (archive)",
    ok: reads.some(Boolean),
    count: reads.reduce((a, r) => a + (r?.posts.length ?? 0), 0),
    note: failures.length ? `${failures.length} of ${subs.length} communities failed: ${failures.slice(0, 2).join("; ")}` : undefined,
  });

  lap("reddit");
  // 2. Reddit's live "hot" ordering, when there is no API key. Best-effort.
  if (!reddit.hasRedditApi()) {
    let ranked = 0;
    let note: string | undefined;
    for (const region of ["IN", "GLOBAL"] as RegionCode[]) {
      try {
        // Reddit's multi-community feed takes a URL path, so only the core.
        const ranks = await reddit.hotRanks(niche.core[region]);
        for (const [id, r] of ranks) {
          const p = posts.get(id);
          if (p) { p.hotRank = r; ranked++; }
        }
      } catch (e) {
        note = `Live Reddit ranking unavailable (${errMessage(e)}); ranked by measured engagement`;
        break;
      }
    }
    sources.push({ source: "Reddit hot ranking", ok: !note, count: ranked, note });
  }

  lap("hot ranks");
  // 3. Hacker News, for the niches it covers.
  if (niche.hackerNews) {
    try {
      const front = await hn.frontPage();
      add(front);
      postsRead += front.length;
      sources.push({ source: "Hacker News", ok: true, count: front.length });
    } catch (e) {
      sources.push({ source: "Hacker News", ok: false, count: 0, note: errMessage(e) });
    }
  }

  // 4. YouTube trending in this category, India and US.
  if (niche.youtubeCategory) {
    if (!yt.hasYouTubeTrending()) {
      sources.push({ source: "YouTube", ok: false, count: 0, note: "Add YOUTUBE_API_KEY to include trending videos" });
    } else {
      const got: Post[] = [];
      const notes: string[] = [];
      for (const geo of ["IN", "US"] as const) {
        try { got.push(...await yt.mostPopular(geo, niche.youtubeCategory, 25)); }
        catch (e) { notes.push(`${geo}: ${errMessage(e)}`); }
      }
      add(got);
      postsRead += got.length;
      sources.push({ source: "YouTube", ok: got.length > 0, count: got.length, note: notes.join("; ") || undefined });
    }
  }

  // 4b. What's happening in the niche in the last 3 days, from Google News:
  // concerts, launches, releases, matches. Kept apart from `posts` until the
  // sample is drawn, since articles carry no reaction counts to rank on.
  const articles = new Map<string, Post>();
  if (niche.newsQueries) {
    const notes: string[] = [];
    for (const region of ["IN", "GLOBAL"] as RegionCode[]) {
      for (const q of niche.newsQueries[region]) {
        try {
          for (const p of (await gnews.search(q, region === "IN", 3)).slice(0, 25)) if (!articles.has(p.id)) articles.set(p.id, p);
        } catch (e) {
          notes.push(`"${q}": ${errMessage(e)}`);
        }
      }
    }
    sources.push({ source: "Google News (events, launches, releases)", ok: articles.size > 0, count: articles.size, note: notes.join("; ") || undefined });
  }
  const news = byCoverage([...articles.values()]).slice(0, 60);

  // 5. Community volume, changes daily, so read at most once a day.
  const volume = await readVolume(niche, previous);

  // 6. What's trending on X, Google, the news, Wikipedia, Bluesky and Instagram
  // for this niche, from the latest signals scan (lib/pulse/trending.ts).
  const trending = trendPosts((await store.get<SignalsScan>(SIGNALS_KEY).catch(() => null))?.value ?? null, niche.id);
  if (trending.length) {
    const counts = new Map<string, number>();
    for (const p of trending) counts.set(p.source, (counts.get(p.source) ?? 0) + 1);
    sources.push({ source: "Trending elsewhere", ok: true, count: trending.length, note: [...counts].map(([s, n]) => `${s} ${n}`).join(", ") });
  }

  lap("hn/youtube/volume");
  // 7. Group into conversations. Trends carry no reaction counts, so they'd
  // never make the cut on engagement: they always go in, on top of the sample.
  const selected = [...selectForClustering([...posts.values()]), ...trending, ...news];
  add(trending);
  add(news);
  let drafts: Draft[] = [];
  let model: string | null = null;
  let aiNote: string | undefined;
  const slots = opts.ai === false ? [] : backgroundModels();
  if (slots.length && selected.length) {
    const failures: string[] = [];
    for (const slot of slots) {
      // Groq's free tier takes ~7K tokens a minute: send it the strongest
      // trends and posts only, and ask for a shorter answer.
      const small = slot.provider === "groq";
      try {
        const r = await clusterWithAI(slot.id, niche.label, small ? compactForSmallModels(selected) : selected, small ? 2500 : 8000, niche.blurb);
        if (r.drafts.length) { drafts = r.drafts; model = r.model; break; }
        failures.push(`${slot.label}: no usable topics`);
      } catch (e) {
        failures.push(`${slot.label}: ${errMessage(e)}`);
      }
    }
    // Topics named by word overlap read like raw post and video titles. When
    // no model answers and there is a scan the model named, keep that one:
    // the step records the failure and the next scan tries again.
    if (!drafts.length && previous?.topics.some((t) => t.groupedBy === "ai")) {
      throw new Error(`No AI model could name topics right now, so the last scan stays (${failures.map((f) => f.split(":")[0]).join(", ")} unavailable)`);
    }
    if (!drafts.length) aiNote = `AI grouping failed (${failures.join("; ")}); grouped by shared words instead.`;
  } else if (opts.ai !== false && !slots.length) {
    aiNote = "No AI key set, so topics are grouped by shared words. Add a free Gemini key in Keys for named conversations and content angles.";
  }
  lap("clustering");
  const groupedBy = drafts.length ? "ai" : "rules";
  if (!drafts.length) drafts = clusterByRules(selected);
  drafts = keepStrongTrends(attachLeftovers(drafts, [...posts.values()]), [...posts.values()]);

  const topics = buildTopics(niche.id, drafts, posts, groupedBy, previous);
  const translated = await translateTopics(topics, slots);
  if (translated) sources.push({ source: "Translated to English", ok: true, count: translated });
  lap("topics");
  const counted = await countWebMentions(topics);
  sources.push({ source: "Web mentions (Bluesky, Hacker News)", ok: counted > 0, count: counted });
  lap("web mentions");
  // Who is behind it: YouTube channels, Reddit posters and Bluesky accounts (lib/pulse/creators.ts).
  const creators = await buildCreators(niche, [...posts.values()], topics).catch((e) => {
    sources.push({ source: "Creators", ok: false, count: 0, note: errMessage(e) });
    return null;
  });
  if (creators) sources.push({ source: "Creators", ok: true, count: creators.week.length });
  lap("creators");
  const keep = new Set(topics.flatMap((t) => t.postIds));
  const scan: NicheScan = {
    niche: niche.id,
    scannedAt: new Date().toISOString(),
    topics,
    // Topic posts plus the strongest of the rest, for the "all threads" list.
    posts: [...posts.values()].filter((p) => keep.has(p.id))
      .concat(selected.filter((p) => !keep.has(p.id)).slice(0, 40)),
    communities: volume.communities,
    dailyVolume: dailyVolumeOf(volume.communities),
    volumeAt: volume.volumeAt,
    sources,
    postsRead,
    model,
    aiNote,
    creators: creators?.week,
    creatorsMonth: creators?.month,
    creatorsSince: creators?.since,
  };
  await store.set(scanKey(niche.id), scan);
  await store.set(summaryKey(niche.id), summarize(scan)).catch(() => {});
  invalidate();
  return scan;
}

/**
 * How many people are talking about each topic beyond the threads we grouped:
 * Bluesky's count of matching posts and Hacker News' count of matching
 * stories and comments, over the last week. Both are the platform's own
 * totals. Counted by the topic's search words, which the model writes as the
 * phrase people actually use; without one, the title's first content words.
 */
async function countWebMentions(topics: Topic[]): Promise<number> {
  let ok = 0;
  await pool(topics, 4, async (t) => {
    const query = t.query || shortQuery(t.title, 3);
    if (!query) return;
    const [bsky, hnCount] = await Promise.all([
      social.blueskyCount(query).catch(() => null),
      hn.mentions(query).catch(() => null),
    ]);
    const web: WebMentions = { query, bluesky: bsky?.count ?? null, blueskyCapped: bsky?.capped, hackernews: hnCount };
    t.web = web;
    if (bsky || hnCount !== null) ok++;
  });
  return ok;
}

export async function scanSignals(): Promise<SignalsScan> {
  const sources: SourceRun[] = [];
  const signals: Signal[] = [];
  const run = async (name: string, fn: () => Promise<Signal[]>) => {
    try {
      const got = await fn();
      signals.push(...got);
      sources.push({ source: name, ok: true, count: got.length });
    } catch (e) {
      sources.push({ source: name, ok: false, count: 0, note: errMessage(e) });
    }
  };
  await Promise.all([
    run("Google Trends India", () => trends.trending("IN")),
    run("Google Trends US", () => trends.trending("US")),
    run("Wikipedia India", () => wiki.topIndia(20)),
    run("Wikipedia global", () => wiki.topGlobal(20)),
    run("Bluesky trending", () => social.blueskyTrending()),
    run("Mastodon trending", () => social.mastodonTrending()),
    run("Mastodon shared links", () => social.mastodonLinks()),
    run("X trending India", () => xtrends.trending("IN")),
    run("X trending worldwide", () => xtrends.trending("GLOBAL")),
    run("Google News India", () => gnews.topStories("IN")),
    run("Google News US", () => gnews.topStories("US")),
  ]);

  // Instagram publishes no trends, so its trending Reels audio comes from CreatorDB's chart.
  const instagramAudio = await creatordb.trendingAudio().catch((e) => {
    sources.push({ source: "Instagram trending audio (CreatorDB)", ok: false, count: 0, note: errMessage(e) });
    return undefined;
  });
  if (instagramAudio) sources.push({ source: "Instagram trending audio (CreatorDB)", ok: true, count: instagramAudio.items.length });
  // India has no Instagram audio chart; its Reels run on what's topping Spotify India.
  const indiaAudio = await kworb.spotifyIndia().catch((e) => {
    sources.push({ source: "Spotify India chart (kworb)", ok: false, count: 0, note: errMessage(e) });
    return undefined;
  });
  if (indiaAudio) sources.push({ source: "Spotify India chart (kworb)", ok: true, count: indiaAudio.items.length });

  // YouTube's trending videos, India and US, across every category: the
  // biggest single read of what people are watching right now.
  const videos: Post[] = [];
  if (yt.hasYouTubeTrending()) {
    for (const geo of ["IN", "US"] as const) {
      try {
        const got = await yt.mostPopular(geo, undefined, 50);
        videos.push(...got);
        sources.push({ source: `YouTube trending ${geo === "IN" ? "India" : "US"}`, ok: true, count: got.length });
      } catch (e) {
        sources.push({ source: `YouTube trending ${geo === "IN" ? "India" : "US"}`, ok: false, count: 0, note: errMessage(e) });
      }
    }
  }

  // Route every trend to the niche it belongs in, so niche scans can use it (lib/pulse/trending.ts).
  const routed = await classifyTrends(signals, instagramAudio?.items ?? [], videos);
  const placed = routed.signals.filter((s) => s.niche).length + routed.audio.filter((a) => a.niche).length + routed.videos.filter((v) => v.niche).length;
  sources.push({
    source: "Trends routed to niches", ok: !!routed.model, count: placed,
    note: routed.model ? undefined : "No AI model answered, so trends were routed by keywords",
  });

  const scan: SignalsScan = {
    scannedAt: new Date().toISOString(), signals: routed.signals, sources,
    instagramAudio: instagramAudio && { ...instagramAudio, items: routed.audio }, indiaAudio,
    videos: routed.videos,
  };
  await store.set(SIGNALS_KEY, scan);
  invalidate();
  return scan;
}

export interface Pulse {
  scans: NicheScan[];
  signals: SignalsScan | null;
}

/** Make / test / skip within each niche, last, after learning has nudged the scores (score.ts rankCalls). */
const callAll = (scans: NicheScan[]) => scans.map((s) => rankCalls(s, NICHE_BY_ID.get(s.niche)?.label ?? s.niche));

const ORDER = new Map(NICHES.map((n, i) => [n.id, i]));
const inOrder = (scans: NicheScan[]) =>
  scans.filter((s) => ORDER.has(s.niche)).sort((a, b) => ORDER.get(a.niche)! - ORDER.get(b.niche)!);

/** Every niche's full scan, posts included. For the assistant; screens use loadSummaries. */
export async function loadPulse(): Promise<Pulse> {
  if (fullCache && Date.now() - fullCache.at < CACHE_MS) return fullCache.value;
  const [docs, signals, learned] = await Promise.all([
    store.list<NicheScan>("scan:"),
    store.get<SignalsScan>(SIGNALS_KEY),
    learningOrNull(),
  ]);
  const scans = inOrder(docs.map((d) => fadeWithAge(rescore(d.value))));
  const value = { scans: callAll(learned ? applyLearning(scans, learned) : scans), signals: signals?.value ?? null };
  fullCache = { at: Date.now(), value };
  return value;
}

/**
 * Every niche's summary: what Pulse, Settings and Explore need, without
 * posts. A niche whose summary is missing or was scored by older formulas is
 * summarised from its full scan once, and the summary saved for next time.
 */
export async function loadSummaries(): Promise<Pulse> {
  if (summariesCache && Date.now() - summariesCache.at < CACHE_MS) return summariesCache.value;
  const [docs, signals, learned] = await Promise.all([
    store.list<NicheScan>("summary:"),
    store.get<SignalsScan>(SIGNALS_KEY),
    learningOrNull(),
  ]);
  const have = new Map(docs.map((d) => d.value).filter((s) => s.scoreVersion === SCORE_VERSION).map((s) => [s.niche, s]));
  const missing = NICHES.filter((n) => !have.has(n.id));
  if (missing.length) {
    await pool(missing, 5, async (n) => {
      const full = await store.get<NicheScan>(scanKey(n.id));
      if (!full) return;
      const summary = summarize(full.value);
      have.set(n.id, summary);
      await store.set(summaryKey(n.id), summary).catch(() => {});
    });
  }
  const scans = inOrder([...have.values()].map((s) => fadeWithAge(s)));
  // What creators reported back nudges verdicts as they are read (lib/feedback.ts).
  const value = { scans: callAll(learned ? applyLearning(scans, learned) : scans), signals: signals?.value ?? null };
  summariesCache = { at: Date.now(), value };
  return value;
}

export async function loadScan(nicheId: string): Promise<NicheScan | null> {
  const [doc, learned] = await Promise.all([store.get<NicheScan>(scanKey(nicheId)), learningOrNull()]);
  if (!doc) return null;
  const scan = fadeWithAge(rescore(doc.value));
  return callAll(learned ? applyLearning([scan], learned) : [scan])[0];
}
