import type { Comment, Discussion, NicheScan, Post, RegionFilter, Topic, TopicMetrics } from "./types";
import { jaccard, terms } from "./utils";

/** What a topic looks like through the region filter. */
export function topicIn(t: Topic, region: RegionFilter): { metrics: TopicMetrics; heat: number; virality: number } {
  if (region === "ALL" || !t.byRegion) return { metrics: t.metrics, heat: t.heat, virality: t.virality };
  return t.byRegion[region];
}

export type RankBy = "heat" | "virality";

/**
 * A topic stays on the feed while its newest thread is at most this old.
 * Generous on purpose: what goes viral isn't only what was posted today, and
 * a fuller feed is better for ideation. Freshness ranks instead (scores fade
 * as threads and scans age), so newer conversations still come first.
 */
export const CURRENT_DAYS = 14;

/** Is this topic still news? Judged by its newest thread, or by its scan for older summaries that don't record one. */
export function isCurrent(t: Pick<Topic, "latestAt">, scannedAt: string, now = Date.now()): boolean {
  return now - Date.parse(t.latestAt ?? scannedAt) <= CURRENT_DAYS * 86_400_000;
}

/** A scan's topics that are still current. Lists use this; a topic's own page still finds the rest by id. */
export const currentTopics = (scan: Pick<NicheScan, "topics" | "scannedAt">, now = Date.now()): Topic[] =>
  // Topics grouped by word overlap, when no AI model answered, are named after
  // a raw post or video title: never good enough for the feed.
  scan.topics.filter((t) => t.groupedBy !== "rules" && isCurrent(t, scan.scannedAt, now));

export function visibleTopics(scan: NicheScan, region: RegionFilter, rankBy: RankBy = "heat"): Topic[] {
  return rankTopics(currentTopics(scan).filter((t) => topicIn(t, region).metrics.posts > 0), region, rankBy);
}

export function rankTopics(topics: Topic[], region: RegionFilter, rankBy: RankBy = "heat"): Topic[] {
  return [...topics].sort((a, b) => (topicIn(b, region)[rankBy] ?? 0) - (topicIn(a, region)[rankBy] ?? 0));
}

/**
 * The best n topics across niches, with variety: at most two from one niche
 * (more when only a niche or two are in play), no second copy of a story
 * another niche also picked up, and no more than two on one theme (say,
 * "halloween"). Order is still by score; when the rules leave the list
 * short, the strongest skipped topics fill it.
 */
export function bestOf(topics: Topic[], region: RegionFilter, rankBy: RankBy, n: number): Topic[] {
  const ranked = rankTopics(topics, region, rankBy);
  const niches = new Set(ranked.map((t) => t.niche)).size;
  const perNiche = Math.max(2, Math.ceil(n / Math.max(1, niches)));
  const picked: { t: Topic; words: string[] }[] = [];
  const perN = new Map<string, number>();
  const perTerm = new Map<string, number>();
  const skipped: Topic[] = [];
  for (const t of ranked) {
    if (picked.length >= n) break;
    const words = [...new Set(terms(t.title))];
    const tooMany = (perN.get(t.niche) ?? 0) >= perNiche;
    const sameStory = picked.some((p) => jaccard(words, p.words) >= 0.5);
    const sameTheme = words.some((w) => (perTerm.get(w) ?? 0) >= 2);
    if (tooMany || sameStory || sameTheme) { if (!sameStory) skipped.push(t); continue; }
    picked.push({ t, words });
    perN.set(t.niche, (perN.get(t.niche) ?? 0) + 1);
    for (const w of words) perTerm.set(w, (perTerm.get(w) ?? 0) + 1);
  }
  const out = picked.map((p) => p.t);
  for (const t of skipped) { if (out.length >= n) break; out.push(t); }
  return rankTopics(out, region, rankBy);
}

export function postsFor(t: Topic, scan: Pick<NicheScan, "posts">, region: RegionFilter): Post[] {
  const byId = new Map(scan.posts.map((p) => [p.id, p]));
  return t.postIds
    .map((id) => byId.get(id))
    .filter((p): p is Post => !!p && (region === "ALL" || p.region === region));
}

/** Niche posts per day for the region, as chart rows. */
export function volumeRows(scan: NicheScan, region: RegionFilter) {
  return scan.dailyVolume.map((d) => ({
    date: d.date,
    IN: region === "GLOBAL" ? 0 : d.IN,
    GLOBAL: region === "IN" ? 0 : d.GLOBAL,
  }));
}

export function weeklyPosts(scan: NicheScan, region: RegionFilter) {
  return scan.communities
    .filter((c) => region === "ALL" || c.region === region)
    .reduce((a, c) => a + c.postsWeek, 0);
}

/** Every comment and reply in a discussion, by id. */
export function commentIndex(d: Discussion): Map<string, Comment> {
  const m = new Map<string, Comment>();
  for (const t of d.threads) for (const c of t.comments) {
    m.set(c.id, c);
    for (const r of c.replies) m.set(r.id, r);
  }
  return m;
}

/**
 * Everyone we can count talking about a topic: every post and comment in its
 * threads, plus matching posts on Bluesky and stories and comments on Hacker
 * News. Web counts are global, so the India filter leaves them out.
 */
export function mentionsOf(t: Topic, region: RegionFilter): { total: number; threads: number; bluesky: number; hackernews: number; capped: boolean } {
  const m = topicIn(t, region).metrics;
  const threads = m.mentions ?? m.posts + m.comments;
  const web = region === "IN" ? null : t.web;
  const bluesky = web?.bluesky ?? 0;
  const hackernews = web?.hackernews ?? 0;
  return { total: threads + bluesky + hackernews, threads, bluesky, hackernews, capped: Boolean(web?.blueskyCapped) };
}
