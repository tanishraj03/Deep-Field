// Shared vocabulary. If a concept is not here, it does not exist in the app.

import type { RegionCode } from "./niches";
export type { RegionCode };

/** "ALL" is the unfiltered view; the other two are where a post happened. */
export type RegionFilter = "ALL" | RegionCode;

export type SourceId =
  | "reddit" | "hackernews" | "youtube" | "news" | "wikipedia"
  | "google-trends" | "bluesky" | "mastodon" | "x" | "lemmy" | "instagram";

/**
 * One conversation as it exists on its platform, a Reddit thread, an HN
 * story, a video. Every number on it was reported by the platform; nothing
 * is estimated. A number we do not have is undefined, never zero.
 */
export interface Post {
  id: string;
  source: SourceId;
  title: string;
  url: string;
  /** r/india, a channel name, a publication. */
  community: string;
  region: RegionCode;
  createdAt: string | null;
  score?: number;
  comments?: number;
  views?: number;
  /**
   * False for Reddit posts younger than ~36h read from the archive: their
   * counts have not been collected yet, so they show volume, not engagement.
   */
  measured: boolean;
  /** Position in the platform's own "hot" ranking, when we read one. */
  hotRank?: number;
  snippet?: string;
  /** Who posted it: a Reddit username, a YouTube channel, a Bluesky display name. */
  author?: string;
  /** The platform's id for them: YouTube channel id, Bluesky handle. */
  authorId?: string;
  /** The language the platform says it's in: YouTube's spoken-language code ("hi", "en-IN"). */
  lang?: string;
  /**
   * Set when this post is an entry on a platform's trending list (X, Google
   * searches, YouTube trending, Wikipedia most-read, news front pages,
   * Bluesky, Instagram Reels audio) rather than a post found by reading.
   */
  trend?: TrendMark;
  /** The platform's own category id (YouTube's videoCategoryId), for routing to a niche. */
  category?: string;
}

/** A place on a trending list, with the platform's own numbers. */
export interface TrendMark {
  /** "#4 trending on X in India", "200K+ searches", "266,300 views yesterday". */
  label: string;
  /** Position on the list, when it is ranked. */
  rank?: number;
  /** The platform's count: posts on X, searches, pageviews, outlets. */
  volume?: number;
  /** Climbing the list over the last hours (X). */
  rising?: boolean;
  /** Hours on the list so far (X). */
  hoursOn?: number;
}

/** One platform a topic is trending on, for the topic page and cards. */
export interface TrendLine {
  source: SourceId;
  region: RegionCode;
  label: string;
  /** For ordering: the platform's count, or a rank-derived stand-in. */
  weight: number;
}

export type Sentiment = "positive" | "negative" | "mixed" | "neutral";

export interface ContentAngle {
  format: string;
  hook: string;
}

/** A cluster of posts that are the same conversation. */
export interface Topic {
  id: string;
  niche: string;
  title: string;
  summary: string;
  whyNow: string;
  sentiment: Sentiment;
  questions: string[];
  angles: ContentAngle[];
  postIds: string[];
  metrics: TopicMetrics;
  /** 0–100 on one scale across every niche: size and momentum. */
  heat: number;
  /** 0–100: how fast it is gathering interactions and views, and how hard each post lands. */
  virality: number;
  /** Should a creator make something on this now? */
  verdict: TopicVerdict;
  /** The same numbers counting only India's or only Global's posts, what the region filter shows. */
  byRegion: Record<RegionCode, { metrics: TopicMetrics; heat: number; virality: number }>;
  /** Change against the closest topic in the previous scan; null if new. */
  heatDelta: number | null;
  isNew: boolean;
  /** When this conversation first appeared on the feed, carried from scan to scan. Older scans lack it. */
  firstSeen?: string;
  /** When its newest thread was posted: a topic with nothing recent leaves the feed (lib/view.ts isCurrent). Older summaries lack it. */
  latestAt?: string;
  /** Every platform it is trending on, strongest first (score.ts trendLines). */
  trending?: TrendLine[];
  /** The language most of its threads are in, when not English (lib/language.ts). */
  language?: string;
  /** The title as it was before translation into English. */
  originalTitle?: string;
  /** "ai" when a model grouped it, "rules" when keyword overlap did. */
  groupedBy: "ai" | "rules";
  /** 2-4 words people use when they mention it, what web mentions are counted by. */
  query?: string;
  /** Mentions beyond the grouped threads, counted by each platform's search over the last 7 days. */
  web?: WebMentions;
}

export interface WebMentions {
  query: string;
  bluesky: number | null;
  /** Bluesky stops counting at 10,000; the real number is higher. */
  blueskyCapped?: boolean;
  hackernews: number | null;
}

export interface TopicVerdict {
  call: "make" | "test" | "skip";
  /** 0–100, the number the call is cut from. */
  score: number;
  /** The two or three facts that decided it, plainly worded. */
  reasons: string[];
  /** What could make it flop, kept apart from the reasons so they never argue with the call. */
  risks?: string[];
  /** The score's parts, each out of its own maximum (score.ts OPPORTUNITY). */
  parts?: { attention: number; momentum: number; reach: number; crowding: number };
}

export interface TopicMetrics {
  posts: number;
  comments: number;
  score: number;
  views: number;
  /** Comments + upvotes/likes + views/100: one number for "how much reaction". */
  engagement: number;
  /** Engagement per hour over at most the last four days, older reaction faded: the velocity behind virality. */
  perHour: number;
  /** Every post and comment in the grouped threads: each one is somebody talking about it. */
  mentions: number;
  communities: number;
  /** Posts in Indian communities, for the India/Global split. */
  postsIN: number;
  postsGLOBAL: number;
  /** Posts younger than 24h, the velocity signal. */
  last24h: number;
  sources: Partial<Record<SourceId, number>>;
}

export type CreatorPlatform = "youtube" | "reddit";

/**
 * Someone whose posts are taking off in a niche this week, on one platform.
 * Built from what the scan read (lib/pulse/creators.ts), so every number is
 * the platform's own: views for YouTube, upvotes and comments for Reddit.
 */
export interface Creator {
  platform: CreatorPlatform;
  id: string;
  name: string;
  url: string;
  avatar: string | null;
  region: RegionCode;
  /** Subscribers or followers, when the platform shares them. */
  followers: number | null;
  /** Their posts in this niche's trending set this week. */
  posts: number;
  /** Total reaction to those posts: views (YouTube), upvotes + comments (Reddit). */
  reach: number;
  /** 0–100: reach, breakout (views against subscribers), relevance to the niche and consistency (lib/pulse/creators.ts). */
  score: number;
  /** Reach against subscribers: 2 means twice their subscriber count in views. YouTube only. */
  breakout: number | null;
  top: { title: string; url: string; reach: number };
}

/** Per-community volume, measured by Reddit's archive. */
export interface CommunityVolume {
  name: string;
  region: RegionCode;
  /** Posts per day over the last ~2 weeks, oldest first. */
  daily: number[];
  postsWeek: number;
}

export interface SourceRun {
  source: string;
  ok: boolean;
  count: number;
  note?: string;
}

export interface NicheScan {
  niche: string;
  scannedAt: string;
  topics: Topic[];
  posts: Post[];
  communities: CommunityVolume[];
  /** Total posts across the niche's communities, per day, oldest first. */
  dailyVolume: { date: string; IN: number; GLOBAL: number }[];
  /** When community volume was last read, it changes daily, so it is reused between scans. */
  volumeAt: string | null;
  sources: SourceRun[];
  /** Every post fetched this scan, before keeping the strongest. */
  postsRead?: number;
  /** Set on slim summaries: the scoring version they were scored with. */
  scoreVersion?: number;
  model: string | null;
  /** Why topics fell back to rules, when they did. */
  aiNote?: string;
  /** Whose posts are taking off in this niche this week, per platform and region. Missing on older scans. */
  creators?: Creator[];
  /** The same over the last 30 days, from the history kept across scans. */
  creatorsMonth?: Creator[];
  /** When that history started, so the page can say how much of a month it covers. */
  creatorsSince?: string;
}

/** Things that are spiking across the whole internet, not tied to a niche. */
export interface Signal {
  id: string;
  source: SourceId;
  title: string;
  url: string;
  region: RegionCode;
  /** "200K+ searches", "1.2 lakh pageviews", "540 posts today". */
  measure: string;
  value: number;
  niche: string | null;
  context?: string;
  /** Posts on X, searches, pageviews or outlets, when the platform gives a count. */
  volume?: number;
  /** Climbing the list over the last hours (X). */
  rising?: boolean;
  /** Hours on the list so far (X). */
  hoursOn?: number;
}

/** One sound on CreatorDB's weekly chart of trending Instagram Reels audio. */
export interface InstagramAudio {
  rank: number;
  song: string;
  artist: string;
  /** The Reels format people use it for: "Outfit Reveal", "Holiday Launch Reveal"… */
  trend: string;
  /** CreatorDB's 0–100 Heat. */
  heat: number | null;
  momentum: string | null;
  /** "190K": Reels using it, as CreatorDB reports it. null when it didn't. */
  reels: string | null;
  /** "#4 Spotify US +3", "YouTube Trending"… */
  charts: string[];
}

/** One song on Spotify India's daily chart: what Indian Reels are being built on. */
export interface IndiaSong {
  rank: number;
  song: string;
  artist: string;
  /** From the chart's own tag, "[Tamil]", when it has one. */
  language: string | null;
  move: string | null;
  /** Days on the chart, and its best position. */
  days: number | null;
  peak: number | null;
  url: string;
}

export interface SignalsScan {
  scannedAt: string;
  signals: Signal[];
  sources: SourceRun[];
  /** Trending Instagram Reels audio this week, from CreatorDB. Missing on older scans. */
  instagramAudio?: { week: string | null; url: string; items: InstagramAudio[] };
  /** Spotify India's daily top songs, the closest free signal for Indian Reels audio. Missing on older scans. */
  indiaAudio?: { date: string | null; url: string; items: IndiaSong[] };
  /** YouTube's trending videos in India and the US, each with the niche it was routed to. Missing on older scans. */
  videos?: { post: Post; niche: string | null }[];
}

/* ───────────── Explore ───────────── */

export interface ExploreSourceResult {
  source: SourceId;
  ok: boolean;
  note?: string;
  /** Total matching conversations in the window, as the source counts them. */
  total: number | null;
  /** True when `total` is a floor (the source caps its result list). */
  capped?: boolean;
  window: string;
}

export interface ExploreResult {
  query: string;
  region: RegionFilter;
  fetchedAt: string;
  sources: ExploreSourceResult[];
  /** Conversations per day by source, oldest first. */
  daily: { date: string; reddit: number; hackernews: number; news: number; youtube: number }[];
  /** Wikipedia pageviews per day for the last 30 days, and the median day of the 60 before. */
  attention: { article: string; url: string; daily: { date: string; views: number }[]; usual?: number | null } | null;
  posts: Post[];
  communities: { name: string; posts: number; region: RegionCode }[];
  regionSplit: { IN: number; GLOBAL: number };
  /** conversations: threads, videos, articles and social posts found. mentions: those plus every comment on them. */
  totals: { conversations: number; comments: number; score: number; views: number; mentions?: number };
  links: { label: string; url: string }[];
  /** Is it worth making content on? Computed from the numbers, before any AI read. */
  opportunity?: ExploreOpportunity;
}

export interface ExploreOpportunity {
  virality: number;
  perHour: number;
  engagementPerConversation: number;
  /** Conversation per day over the last 3 days against the 4 before; 1 = flat. */
  momentum: number | null;
  /** Wikipedia views over the last 3 days against the 7 before. */
  attention: number | null;
  saturation: { videos: number; views: number };
  score: number;
  call: TopicVerdict["call"];
  signals: string[];
  /** Is there a story this week, or only the usual chatter about a familiar subject? Absent on older results. */
  story?: StoryCheck;
}

/**
 * The second check on a searched topic, beside reaction and momentum: a lot
 * of talk about a planet, a celebrity or a sport is normal, and is not by
 * itself a reason to make something.
 */
export interface StoryCheck {
  /** This week's Wikipedia views against the article's usual day; 1 = normal. Null when there is no article or history. */
  novelty: number | null;
  /** Share of the posts found that name the topic in their title, rather than in passing. */
  relevance: number;
  /** The words most of those posts share besides the topic itself, and how many of them do. */
  focus: { phrase: string; share: number } | null;
  /** Always-on conversation with no new story this week. */
  evergreen: boolean;
  /** One line, for the screen. */
  label: string;
}

export interface ExploreInsight {
  summary: string;
  threads: { title: string; detail: string }[];
  sentiment: { label: Sentiment; detail: string };
  questions: string[];
  angles: ContentAngle[];
  /** One-line headline of the decision, kept for older cached insights. */
  verdict: string;
  /** The final call. `base` is the score from the numbers alone, before the model read the posts. */
  decision?: { call: TopicVerdict["call"]; score: number; base?: number; reasons: string[]; risks: string[]; gap: string };
  model: string;
}

/* ───────────── What people are saying ───────────── */

/**
 * One comment, reply or social post, as its platform reported it. Scores
 * follow the same rule as posts: a number we do not have is undefined.
 */
export interface Comment {
  id: string;
  source: SourceId;
  /** The Post this was said under; for Bluesky, the search it came from. */
  postId: string;
  author: string;
  text: string;
  url: string;
  createdAt: string | null;
  /** Upvotes or likes. Hacker News does not publish comment points. */
  score?: number;
  /** Replies the platform counted, not only the ones we kept. */
  replyCount?: number;
  /** Set on replies: the comment this answers. */
  parentId?: string;
  /** The best replies, one level deep. */
  replies: Comment[];
}

/** The comments read from one thread, or one social search. */
export interface CommentThread {
  postId: string;
  source: SourceId;
  title: string;
  url: string;
  community: string;
  region: RegionCode;
  ok: boolean;
  note?: string;
  comments: Comment[];
}

/** A comment the analyst picked because it explains why the conversation is spreading. */
export interface VoicePick {
  commentId: string;
  /** One line: what this comment reveals. Empty when ranked without AI. */
  why: string;
  role: "driver" | "pushback" | "insider" | "question" | "evidence" | "mood";
}

export interface Discussion {
  /** What was read: a scanned topic or an Explore query. */
  subject: { type: "topic"; niche: string; topicId: string; title: string } | { type: "query"; query: string; region: RegionFilter };
  fetchedAt: string;
  threads: CommentThread[];
  /** Ranked, most revealing first. */
  picks: VoicePick[];
  themes: { label: string; detail: string; commentIds: string[] }[];
  /** 1-2 sentences on what the comments say about why this is spreading. */
  takeaway: string;
  /** null when ranked by votes because no model was available. */
  model: string | null;
  note?: string;
}
