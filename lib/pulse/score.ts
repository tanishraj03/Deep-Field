import type { NicheScan, Post, SourceId, Topic, TopicMetrics, TopicVerdict } from "@/lib/types";
import { cleanTitle, compact, noEmDash } from "@/lib/utils";
import { hash, jaccard, terms } from "@/lib/utils";
import { languageOf, topicLanguage } from "@/lib/language";
import { CURRENT_DAYS, isCurrent } from "@/lib/view";
import type { Draft } from "./cluster";
import { trendLines } from "./trending";

/** One post's reaction: comments, upvotes or likes, and views at 100 to one. */
export function engagementOf(p: Post): number {
  return (p.comments ?? 0) + (p.score ?? 0) + (p.views ?? 0) / 100;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * How much a post's reaction counts towards how hot its topic is now: in
 * full for three days, then halving every two (a week-old thread counts a
 * quarter). Reddit's counts only settle ~36h after posting, so a scan reads
 * eight days back; without this, a story's oldest megathreads kept it on top
 * for as long as they stayed in the window.
 */
export function recencyWeight(p: Post, now: number): number {
  if (!p.createdAt) return 0.5;
  const hours = (now - Date.parse(p.createdAt)) / HOUR;
  return hours <= 72 ? 1 : Math.pow(0.5, (hours - 72) / 48);
}

/** The pace window: reactions per hour are measured over at most the last four days. */
const PACE_HOURS = 96;

/** `now` is when the posts were read, so a stored scan's pace does not decay as it ages. */
export function metricsFor(posts: Post[], now = Date.now()): TopicMetrics {
  const dayAgo = now - DAY;
  const sources: Partial<Record<SourceId, number>> = {};
  for (const p of posts) sources[p.source] = (sources[p.source] ?? 0) + 1;
  const engagement = posts.reduce((a, p) => a + engagementOf(p), 0);
  const recent = posts.reduce((a, p) => a + engagementOf(p) * recencyWeight(p, now), 0);
  const first = Math.min(...posts.map((p) => (p.createdAt ? Date.parse(p.createdAt) : now)));
  // At least two hours, so a thread posted ten minutes ago cannot claim a
  // thousand-per-hour pace off its first few votes; at most four days, with
  // older reaction faded, so the pace is today's, not the story's average.
  const hours = Math.min(PACE_HOURS, Math.max(2, (now - first) / HOUR));
  return {
    posts: posts.length,
    comments: posts.reduce((a, p) => a + (p.comments ?? 0), 0),
    score: posts.reduce((a, p) => a + (p.source === "youtube" ? 0 : p.score ?? 0), 0),
    views: posts.reduce((a, p) => a + (p.views ?? 0), 0),
    engagement: Math.round(engagement),
    mentions: posts.length + posts.reduce((a, p) => a + (p.comments ?? 0), 0),
    perHour: Math.round(recent / hours),
    communities: new Set(posts.map((p) => p.community)).size,
    postsIN: posts.filter((p) => p.region === "IN").length,
    postsGLOBAL: posts.filter((p) => p.region === "GLOBAL").length,
    last24h: posts.filter((p) => p.createdAt && Date.parse(p.createdAt) >= dayAgo).length,
    sources,
  };
}

/**
 * When a story started, for fatigue: when the feed first showed it, or,
 * if earlier, when a quarter of its threads already existed. The second
 * covers scans from before first-seen was recorded, and a topic the model
 * renamed between scans (which resets first-seen).
 */
function storyStart(posts: Post[], firstSeen: string | undefined, now: number): number {
  const times = posts.map((p) => (p.createdAt ? Date.parse(p.createdAt) : now)).sort((a, b) => a - b);
  const quarter = times[Math.floor((times.length - 1) / 4)] ?? now;
  return Math.min(quarter, firstSeen ? Date.parse(firstSeen) : now);
}

/**
 * Heat points a topic loses for lingering: nothing for its first two days,
 * then 5 a day up to 20. A story still moving is exempt: a quarter of its
 * threads are under two days old, or a quarter of its reaction (recency-
 * weighted) came from them. A handful of small new threads on a week-old
 * story is not enough; the reaction has to be new too.
 */
export function fatigueOf(posts: Post[], firstSeen: string | undefined, now: number): number {
  if (!posts.length) return 0;
  const days = (now - storyStart(posts, firstSeen, now)) / DAY;
  if (days <= 2) return 0;
  const isFresh = (p: Post) => !!p.createdAt && now - Date.parse(p.createdAt) < 2 * DAY;
  const fresh = posts.filter(isFresh);
  const reaction = (list: Post[]) => list.reduce((a, p) => a + engagementOf(p) * recencyWeight(p, now), 0);
  const total = reaction(posts);
  if (fresh.length >= posts.length / 4 || (total > 0 && reaction(fresh) >= total / 4)) return 0;
  return Math.min(20, Math.round((days - 2) * 5));
}

/**
 * Heat, 0–100, on one absolute scale so topics compare across niches: how
 * hot the conversation is now.
 *
 * Inputs are only things the platforms reported. Reaction (comments,
 * upvotes/likes, views) carries most of the weight, because that is what
 * decides whether content on it lands, and it is recency-weighted
 * (recencyWeight) so last week's megathreads fade. Breadth (posts,
 * communities) and velocity (posts in the last day, Reddit's live hot
 * ranking) add to it. Logs keep a single mega-thread from drowning out a
 * conversation happening everywhere at once, and the curve is wide enough
 * that the biggest stories still separate instead of all reading 85–88.
 */
export function heatOf(m: TopicMetrics, posts: Post[], now = Date.now()): number {
  if (!posts.length) return 0;
  const w = posts.map((p) => recencyWeight(p, now));
  const sum = (f: (p: Post) => number) => posts.reduce((a, p, i) => a + f(p) * w[i], 0);
  const comments = sum((p) => p.comments ?? 0);
  const score = sum((p) => (p.source === "youtube" ? 0 : p.score ?? 0));
  const views = sum((p) => p.views ?? 0);
  const weightedPosts = w.reduce((a, x) => a + x, 0);
  const hot = posts.reduce((a, p) => a + (p.hotRank ? Math.max(0, 1 - p.hotRank / 100) : 0), 0);
  const raw =
    Math.log1p(comments) * 1.0 +
    Math.log1p(score) * 0.8 +
    Math.log1p(views) * 0.7 +
    Math.min(weightedPosts, 20) * 0.5 +
    Math.min(m.communities, 8) * 1.0 +
    Math.min(m.last24h, 10) * 0.6 +
    Math.min(hot, 5) * 1.0;
  return Math.round(100 * (1 - Math.exp(-raw / HEAT_SPREAD)));
}

/** The heat curve's width: larger spreads the top end further apart. Tuned on real scans (scripts/score-report.ts). */
const HEAT_SPREAD = 30;

/**
 * Virality, 0–100: not how much is being said but how fast it is spreading.
 * Mostly engagement per hour since the first post, plus how hard the average
 * post lands, one thread pulling thousands of reactions is viral even alone.
 * Roughly: 10 reactions/hour ≈ 35, 100/hour ≈ 55, 1,000/hour ≈ 75, 10,000+ ≈ 90.
 */
export function viralityOf(m: Pick<TopicMetrics, "posts" | "perHour" | "engagement">): number {
  if (!m.posts) return 0;
  const raw = 0.75 * Math.log1p(m.perHour) + 0.25 * Math.log1p(m.engagement / m.posts);
  return Math.round(100 * (1 - Math.exp(-raw / 4.4)));
}

/** Make / test / skip from a 0–100 opportunity score, one cut for every screen. */
export const callOf = (score: number): TopicVerdict["call"] => (score >= 62 ? "make" : score >= 42 ? "test" : "skip");

/**
 * The opportunity score, 0–100: should a creator make something on this now?
 * Built from four parts, each from the platforms' own numbers, so the reasons
 * shown are the parts themselves and can never argue with the call:
 *
 *  - attention (max 40): how many people are on it right now. X's list
 *    position and post count, Google searches, trending YouTube views,
 *    Wikipedia pageviews, news outlets, and the comments in the threads.
 *  - momentum (max 30): is it still building? Climbing X's list, new to it,
 *    posted in the last day, rising since the last scan.
 *  - reach (max 20): how many platforms it has crossed onto. One subreddit is
 *    a conversation; X plus Google plus YouTube is a moment.
 *  - crowding (max -15): it's late. Big creators already covered it, or the
 *    story is days old and has gone quiet.
 */
export const OPPORTUNITY = { attention: 40, momentum: 30, reach: 20, crowding: 15 } as const;

const HOURS = (iso: string | null | undefined, now: number) => (iso ? (now - Date.parse(iso)) / HOUR : Infinity);

export function verdictOf(t: Pick<Topic, "heatDelta" | "metrics">, posts: Post[], now = Date.now()): TopicVerdict {
  const m = t.metrics;
  const lines = trendLines(posts);
  const good: { pts: number; text: string }[] = [];
  const risks: string[] = [];
  const on = (src: string, region?: string) => lines.find((l) => l.source === src && (!region || l.region === region));
  const list = (src: string) => posts.filter((p) => p.source === src && p.trend);

  // Attention: what each platform reports, scored on its own scale.
  let attention = 0;
  const att = (pts: number, text: string) => { attention += pts; good.push({ pts, text }); };
  const x = list("x").sort((a, b) => (a.trend!.rank ?? 99) - (b.trend!.rank ?? 99))[0];
  if (x) {
    const r = x.trend!.rank ?? 50, v = x.trend!.volume ?? 0;
    att((r <= 5 ? 14 : r <= 10 ? 11 : r <= 25 ? 7 : 4) + (v >= 50_000 ? 5 : v >= 10_000 ? 3 : 0), on("x", x.region)!.label);
  }
  const searches = Math.max(0, ...list("google-trends").map((p) => p.trend!.volume ?? 0));
  if (list("google-trends").length) {
    att(searches >= 200_000 ? 14 : searches >= 50_000 ? 11 : searches >= 10_000 ? 8 : 5, on("google-trends", "IN")?.label ?? on("google-trends")!.label);
  }
  const vids = posts.filter((p) => p.source === "youtube" && p.trend);
  if (vids.length) {
    const views = vids.reduce((a, p) => a + (p.views ?? 0), 0);
    const best = Math.min(...vids.map((p) => p.trend!.rank ?? 99));
    att((views >= 50_000_000 ? 16 : views >= 10_000_000 ? 13 : views >= 2_000_000 ? 10 : views >= 300_000 ? 6 : 3) + (best <= 5 ? 5 : best <= 10 ? 3 : 0),
      on("youtube", "IN")?.label ?? on("youtube")!.label);
  }
  const wikiViews = Math.max(0, ...list("wikipedia").map((p) => p.trend!.volume ?? 0));
  if (list("wikipedia").length) att(wikiViews >= 100_000 ? 9 : wikiViews >= 25_000 ? 6 : 3, on("wikipedia", "IN")?.label ?? on("wikipedia")!.label);
  const outlets = Math.max(0, ...list("news").map((p) => p.trend!.volume ?? 1));
  if (list("news").length) att(outlets >= 5 ? 7 : 4, on("news", "IN")?.label ?? on("news")!.label);
  for (const src of ["bluesky", "instagram", "mastodon"] as const) {
    if (list(src).length) att(src === "instagram" ? 6 : 3, on(src)!.label);
  }
  // News articles from the niche's searches: how many outlets are covering it.
  const articles = posts.filter((p) => !p.trend && p.source === "news");
  const outletCount = new Set(articles.map((p) => p.community)).size;
  // Several outlets on one event in a few days is a story people are following.
  if (outletCount) att(outletCount >= 8 ? 14 : outletCount >= 5 ? 11 : outletCount >= 3 ? 7 : 2, `Covered by ${outletCount} ${outletCount === 1 ? "outlet" : "outlets"} in the last 3 days`);
  // The threads: real people arguing about it is what makes content land.
  const threads = posts.filter((p) => !p.trend && p.source !== "news");
  const comments = threads.reduce((a, p) => a + (p.comments ?? 0), 0);
  if (threads.length) {
    const pts = comments >= 3000 ? 12 : comments >= 800 ? 9 : comments >= 200 ? 6 : comments >= 40 ? 3 : 1;
    att(pts, `${compact(comments)} comments across ${threads.length} ${threads.length === 1 ? "thread" : "threads"}${m.communities > 1 ? ` in ${m.communities} places` : ""}`);
  }
  attention = Math.min(OPPORTUNITY.attention, attention);

  // Momentum: is it still building?
  let momentum = 0;
  // `order` ranks the reason among the others; it defaults to its points.
  const mom = (pts: number, text: string, order = pts) => { momentum += pts; good.push({ pts: order, text }); };
  // On a trending list at scan time counts as current, whenever it was first posted
  // (a video uploaded last week and trending today is today's story).
  const newest = Math.min(...posts.map((p) => (p.trend ? 0 : HOURS(p.createdAt, now))));
  if (x?.trend?.rising) mom(10, `Climbing X's trending list${x.trend.hoursOn !== undefined && x.trend.hoursOn <= 3 ? `, on it for ${Math.max(1, Math.round(x.trend.hoursOn))}h` : ""}`);
  else if (x?.trend?.hoursOn !== undefined && x.trend.hoursOn <= 3) mom(6, `Just started trending on X (${Math.max(1, Math.round(x.trend.hoursOn))}h ago)`);
  const freshThreads = [...threads, ...articles].filter((p) => HOURS(p.createdAt, now) <= 24).length;
  if (freshThreads >= 3) mom(8, `${freshThreads} new posts and stories in the last 24 hours`);
  else if (freshThreads >= 1) mom(4, `New posts or stories in the last 24 hours`);
  if (newest <= 24 && lines.length) mom(8, "On today's trending lists", 0);
  if (t.heatDelta !== null && t.heatDelta >= 5) mom(6, `Heating up: up ${t.heatDelta} since the last scan`);
  if (m.perHour >= 300) mom(5, `~${compact(m.perHour)} reactions an hour`);
  momentum = Math.min(OPPORTUNITY.momentum, momentum);

  // Reach: how many platforms, and both India and the world.
  const platforms = new Set([...lines.map((l) => l.source), ...threads.map((p) => p.source), ...articles.map((p) => p.source)]);
  const both = posts.some((p) => p.region === "IN") && posts.some((p) => p.region === "GLOBAL");
  // One platform is still reach when it's near the top of that platform's list.
  const topTen = posts.some((p) => (p.trend?.rank ?? 99) <= 10);
  let reach = [0, topTen || outletCount >= 3 ? 5 : 0, 8, 13, 17][Math.min(4, platforms.size)] + (both ? 3 : 0);
  reach = Math.min(OPPORTUNITY.reach, reach);
  if (platforms.size >= 3) good.push({ pts: reach, text: `On ${platforms.size} platforms: ${[...platforms].map(platformName).join(", ")}` });
  else if (platforms.size === 1) risks.push(`Only on ${platformName([...platforms][0])} so far`);

  // Crowding: late, or already covered.
  let crowding = 0;
  // Many big videos means creators are already on it. Mildly: on YouTube's
  // trending list those videos are also the proof that it's hot.
  const bigVideos = posts.filter((p) => p.source === "youtube" && (p.views ?? 0) >= 1_000_000);
  if (bigVideos.length >= 4) {
    crowding += 3;
    risks.push(`Already covered: ${bigVideos.length} videos past 1M views`);
  }
  if (t.heatDelta !== null && t.heatDelta <= -5) {
    crowding += 6;
    risks.push(`Cooling: down ${-t.heatDelta} since the last scan`);
  }
  if (newest > 72) {
    crowding += newest > 120 ? 8 : 5;
    risks.push(`Gone quiet: newest post ${Math.round(newest / 24)} days ago`);
  } else if (!freshThreads && !lines.length && threads.length) {
    risks.push("No new posts in the last 24 hours");
  }
  // Reaction per hour only means something for posts that have reactions.
  if (m.perHour < 20 && !lines.length && !articles.length) risks.push("Slow reaction: under 20 an hour");
  crowding = Math.min(OPPORTUNITY.crowding, crowding);

  const score = Math.round(Math.max(0, Math.min(100, attention + momentum + reach - crowding)));
  return {
    call: callOf(score),
    score,
    reasons: good.sort((a, b) => b.pts - a.pts).slice(0, 4).map((g) => g.text),
    risks: risks.slice(0, 3),
    parts: { attention, momentum, reach, crowding },
  };
}

const NAMES: Partial<Record<string, string>> = {
  x: "X", "google-trends": "Google", youtube: "YouTube", wikipedia: "Wikipedia", news: "News",
  bluesky: "Bluesky", mastodon: "Mastodon", instagram: "Instagram", reddit: "Reddit", hackernews: "Hacker News",
};
const platformName = (s: string) => NAMES[s] ?? s;

/**
 * A set of posts' metrics, heat and virality, both less any fatigue: a
 * lingering story is neither hot nor spreading, however big it once was.
 */
function scores(posts: Post[], now: number, firstSeen?: string) {
  const metrics = metricsFor(posts, now);
  if (!posts.length) return { metrics, heat: 0, virality: 0 };
  const tired = fatigueOf(posts, firstSeen, now);
  // Trending on X, Google, the news, Wikipedia, Bluesky or Instagram as well
  // as in the threads: the conversation has spread, so it is hotter and
  // spreading faster than its thread counts alone say.
  const lines = trendLines(posts);
  const boost = Math.min(26, lines.length * 7 + lines.filter((l) => /^#([1-9]|10)\b/.test(l.label)).length * 3);
  return {
    metrics,
    heat: Math.min(100, Math.max(0, heatOf(metrics, posts, now) - tired + boost)),
    virality: Math.min(100, Math.max(0, viralityOf(metrics) - tired + Math.round(boost * 0.6))),
  };
}

const regional = scores;

/**
 * Heat and virality as of now, not as of the scan. A scan is scored at the
 * moment it read the posts, so a niche that hasn't been rescanned would keep
 * last month's heat and outrank today's conversations. A day old, a scan
 * counts in full; after that its scores halve every two days, the same pace
 * recencyWeight fades a thread. Done on read, so summaries (which carry no
 * posts to re-score) fade too.
 */
export function fadeWithAge(scan: NicheScan, now = Date.now()): NicheScan {
  const hours = (now - Date.parse(scan.scannedAt)) / HOUR;
  if (!(hours > 24)) return scan;
  const k = Math.pow(0.5, (hours - 24) / 48);
  const fade = <T extends { heat: number; virality: number }>(x: T): T =>
    ({ ...x, heat: Math.round(x.heat * k), virality: Math.round(x.virality * k) });
  const topics = scan.topics.map((t) => ({
    ...fade(t),
    byRegion: t.byRegion && { IN: fade(t.byRegion.IN), GLOBAL: fade(t.byRegion.GLOBAL) },
  }));
  return { ...scan, topics: topics.sort((a, b) => b.heat - a.heat) };
}

/** How many of each niche's current topics are "make now", and how many more are "worth testing", whatever their absolute scores. */
export const MAKE_PER_NICHE = 3;
export const TEST_PER_NICHE = 3;

/**
 * Make / test / skip within the niche. The absolute cut (callOf) is the same
 * for every niche, so a quiet niche never had anything to make, yet every
 * niche has a best thing to make today. The niche's strongest current topics
 * by opportunity score are "make now" and the next are "worth testing"; a
 * topic that clears the absolute bar keeps its call wherever it ranks, and
 * one that has gone quiet (lib/view.ts isCurrent) is never recommended.
 * Run after learning nudges scores, so what creators reported still counts.
 */
export function rankCalls(scan: NicheScan, label: string, now = Date.now()): NicheScan {
  const ranked = scan.topics
    .filter((t) => t.verdict && isCurrent(t, scan.scannedAt, now))
    .sort((a, b) => b.verdict.score - a.verdict.score);
  const place = new Map(ranked.map((t, i) => [t.id, i]));
  const topics = scan.topics.map((t): Topic => {
    if (!t.verdict) return t;
    const i = place.get(t.id);
    if (i === undefined) {
      return { ...t, verdict: { ...t.verdict, call: "skip", risks: [`Gone quiet: no new post in ${CURRENT_DAYS} days`, ...(t.verdict.risks ?? [])].slice(0, 3) } };
    }
    // Promoted on rank: say so first. Its reasons are only ever the score's
    // positive parts and its downsides sit apart as risks, so the explanation
    // never argues with the call.
    if (i < MAKE_PER_NICHE && t.verdict.call !== "make") {
      return { ...t, verdict: { ...t.verdict, call: "make", reasons: [`#${i + 1} pick in ${label} today`, ...t.verdict.reasons].slice(0, 4) } };
    }
    if (i < MAKE_PER_NICHE + TEST_PER_NICHE && t.verdict.call === "skip") {
      return { ...t, verdict: { ...t.verdict, call: "test" } };
    }
    return t;
  });
  return { ...scan, topics };
}

/**
 * Re-score a stored scan with the current formulas. Scans are kept for hours
 * and formulas change; scoring on read keeps every screen on one scale.
 */
export function rescore(scan: NicheScan): NicheScan {
  const byId = new Map(scan.posts.map((p) => [p.id, p]));
  const now = Date.parse(scan.scannedAt);
  const topics = scan.topics.map((t) => {
    const posts = t.postIds.map((id) => byId.get(id)).filter((p): p is Post => !!p);
    if (!posts.length) return t;
    const { metrics, heat, virality } = scores(posts, now, t.firstSeen);
    // On a trending list when scanned counts as current then, whenever it was first posted.
    const times = posts.map((p) => (p.trend ? now : p.createdAt ? Date.parse(p.createdAt) : NaN)).filter(Number.isFinite);
    // Text written before the no-em-dash rule is cleaned as it is read.
    const scored = {
      ...t, metrics, heat, virality,
      latestAt: times.length ? new Date(Math.max(...times)).toISOString() : t.latestAt,
      // A translated title names the language it came from, even when most threads are English.
      language: topicLanguage(posts.map((p) => p.title)) ?? (t.originalTitle ? languageOf(t.originalTitle) : undefined),
      title: cleanTitle(noEmDash(t.title)), summary: noEmDash(t.summary), whyNow: noEmDash(t.whyNow),
      questions: t.questions.map(noEmDash), angles: t.angles.map((a) => ({ ...a, hook: noEmDash(a.hook) })),
    };
    return {
      ...scored,
      verdict: verdictOf(scored, posts, now),
      trending: trendLines(posts),
      byRegion: {
        IN: regional(posts.filter((p) => p.region === "IN"), now, t.firstSeen),
        GLOBAL: regional(posts.filter((p) => p.region === "GLOBAL"), now, t.firstSeen),
      },
    };
  });
  return {
    ...scan,
    topics: topics.sort((a, b) => b.heat - a.heat),
    sources: scan.sources.map((s) => (s.note ? { ...s, note: noEmDash(s.note) } : s)),
    aiNote: scan.aiNote && noEmDash(scan.aiNote),
  };
}

/**
 * Turn the model's (or the rules') groups into scored topics, matched to the
 * previous scan so each knows whether it is new, rising or cooling, and how
 * long it has been on the feed.
 */
export function buildTopics(
  niche: string,
  drafts: Draft[],
  byId: Map<string, Post>,
  groupedBy: "ai" | "rules",
  previous: { topics: Topic[]; scannedAt: string } | null = null,
): Topic[] {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const postsOf = (ids: string[]) => ids.map((id) => byId.get(id)).filter((p): p is Post => !!p);
  const prevTopics = previous?.topics ?? [];

  const topics = drafts.map((d): Topic => {
    const posts = postsOf(d.postIds);
    const metrics = metricsFor(posts, now);
    return {
      id: hash(`${niche}:${d.title}:${d.postIds.slice(0, 3).join(",")}`),
      virality: viralityOf(metrics),
      verdict: { call: "skip", score: 0, reasons: [] },
      niche,
      title: d.title,
      summary: d.summary,
      whyNow: d.whyNow,
      sentiment: d.sentiment,
      questions: d.questions,
      angles: d.angles,
      postIds: d.postIds,
      query: d.query,
      metrics,
      heat: 0,
      byRegion: { IN: regional([], now), GLOBAL: regional([], now) },
      heatDelta: null,
      // "New" only means something once there is a previous scan to compare to.
      isNew: prevTopics.length > 0,
      firstSeen: nowIso,
      groupedBy,
    };
  }).filter((t) => t.metrics.posts > 0);

  // Match each topic to its closest relative in the previous scan, by shared
  // threads first and shared words second: it inherits when it was first
  // seen, and says whether it is rising.
  const prev = prevTopics.map((t) => ({ t, words: terms(`${t.title} ${t.summary}`), ids: new Set(t.postIds) }));
  const matched = new Map<Topic, Topic>();
  for (const t of topics) {
    const words = terms(`${t.title} ${t.summary}`);
    let best: { t: Topic; s: number } | null = null;
    for (const p of prev) {
      const shared = t.postIds.filter((id) => p.ids.has(id)).length;
      const s = shared ? 0.5 + shared / t.postIds.length : jaccard(words, p.words);
      if (s >= 0.3 && (!best || s > best.s)) best = { t: p.t, s };
    }
    if (best) {
      t.isNew = false;
      // Scans from before first-seen was recorded: it was there at least since that scan.
      t.firstSeen = best.t.firstSeen ?? previous?.scannedAt ?? nowIso;
      matched.set(t, best.t);
    }
  }

  for (const t of topics) {
    const posts = postsOf(t.postIds);
    const all = scores(posts, now, t.firstSeen);
    t.language = topicLanguage(posts.map((p) => p.title));
    t.metrics = all.metrics;
    t.heat = all.heat;
    t.virality = all.virality;
    t.byRegion = {
      IN: regional(posts.filter((p) => p.region === "IN"), now, t.firstSeen),
      GLOBAL: regional(posts.filter((p) => p.region === "GLOBAL"), now, t.firstSeen),
    };
    const before = matched.get(t);
    if (before) t.heatDelta = t.heat - before.heat;
    t.verdict = verdictOf(t, posts);
  }
  return topics.sort((a, b) => b.heat - a.heat);
}
