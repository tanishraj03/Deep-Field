import type { Comment, CommentThread, ExploreResult, Post } from "@/lib/types";
import { compact, relativeTime } from "@/lib/utils";

/** One post as a single dense line the model can cite by index. */
export function postLine(p: Post, i: number): string {
  const nums = [
    p.comments !== undefined ? `${compact(p.comments)} comments` : null,
    p.score !== undefined ? `${compact(p.score)} ${p.source === "youtube" ? "likes" : "upvotes"}` : null,
    p.views !== undefined ? `${compact(p.views)} views` : null,
    p.hotRank ? `hot #${p.hotRank}` : null,
    p.trend && p.source === "youtube" ? p.trend.label : null,
    !p.measured && p.source === "reddit" ? "new, not yet counted" : null,
  ].filter(Boolean).join(" · ");
  const snippet = p.snippet ? ` | ${p.snippet.slice(0, 140)}` : "";
  return `[${i}] ${p.community} (${p.region === "IN" ? "India" : "Global"}) · ${relativeTime(p.createdAt)}${nums ? ` · ${nums}` : ""} | ${p.title}${snippet}`;
}

export const CLUSTER_SYSTEM = `You are the research analyst behind a content team. You read raw social posts and name the distinct conversations the internet is having, so the team knows what to make content about.

Return JSON only, shaped exactly:
{"topics":[{
  "title": "specific, max 8 words, naming the actual thing (a product, person, event, claim, habit), never a category",
  "query": "2-3 words people literally type when they mention this in a post (e.g. \"iphone duo\", \"zepto layoffs\", \"sanju samson\"), used to count mentions across the web, so no generic words",
  "summary": "2 sentences: what people are actually saying, the tension or debate",
  "whyNow": "1 sentence: why this is being discussed right now",
  "sentiment": "positive" | "negative" | "mixed" | "neutral",
  "questions": ["up to 3 questions people are asking, phrased the way they would ask them"],
  "angles": [{"format": "Reel" | "Short" | "Carousel" | "Long-form video" | "Thread" | "Meme" | "Newsletter", "hook": "a specific, scroll-stopping hook or title for this conversation"}],
  "posts": [indices of the posts that belong to this conversation]
}]}

Rules:
- 12 to 16 topics, strongest first. Strongest means what the most people are paying attention to right now: being on today's trending lists (below) counts most, then reaction (comments, upvotes, views). How many posts there are counts least.
- Lines like "#4 trending on X in India, 54K posts, climbing", "200K+ searches", "#3 trending on YouTube in India", "covered by 5+ outlets", "266,300 views yesterday", "#3 trending on Bluesky" or "trending Reels audio" are today's trending lists from X, Google, YouTube, Google News, Wikipedia, Bluesky and Instagram. List entries have no reaction counts, so never judge them by reaction. Put each trend in the conversation it is about, and lead with conversations that trend on several platforms.
- A trend that fits this niche but matches no other posts is a topic of its own: creators want to ride what is trending right now. Include every strong one (top-10 on X, big search or view numbers, several platforms). Name it for what is actually happening (for "#AUSvsNZ" with "Tom Latham" trending: the match and what happened in it), and say in "whyNow" where and how high it is trending.
- A topic needs at least 2 posts, unless a single post drew far more discussion than the rest, or it is a trend.
- Every topic must be one a creator in THIS niche would make content about, judged by the niche's description. Communities drift: a jobs subreddit argues about politics, a city subreddit about cricket. Leave out any story that belongs to a different niche (politics and court cases are News, not Careers; a film is Entertainment, not Cities), however big it is. Fewer, on-niche topics beat a full list.
- Events are prime content: concerts and tours, festivals, matches and tournaments, launches, premieres and releases, award shows, sales, exams and results. When posts or articles mention one that people are excited or arguing about, make it a topic, named with the event and, when given, where and when ("Diljit Dosanjh's Dil-Luminati tour hits Mumbai this weekend").
- Every index must come from the list. A post belongs to at most one topic.
- A topic is one specific story, not a subject. Only include a post if it is clearly about that exact story: for "iPhone Duo screen cracks", a post about an iPhone 17 bug or a general iPhone question does NOT belong. Leave loosely related posts out rather than padding a topic with them.
- Write every title, summary, question and hook in English, whatever language the posts are in. Translate the gist; never copy a non-English post title as the topic title.
- A title is your own words naming the story, like a news headline: "Shubman Gill hits his 24th international hundred", "Karan Aujla's Straight Up tops YouTube India". Never copy a video or post title, and never use emojis, hashtags, channel names, ALL CAPS, or tags like "Official Video" or "Part 14". A vlog or a skit is not a story: name the trend it is part of ("Hindi family comedy shorts take over YouTube India"), or leave it out.
- Favour what is happening now. Each post line shows its age: a story with fresh posts in the last two days beats one whose posts are mostly a week old. Do not lead with a story that has gone quiet.
- Skip weekly/megathreads, moderator notices, self-promotion and individual "help me" posts that are not part of a wider conversation, unless many people are asking the same thing, which IS a conversation ("Everyone is asking whether X…").
- Prefer conversations with real engagement or that appear across several communities.
- India matters as much as the rest of the world. When the list has India posts or India trends (X in India, Google in India, YouTube in India, Wikipedia India, Google News India), at least 5 topics must be India-led, built on those.
- Write 2-3 angles per topic. Hooks must be specific to this conversation, not generic advice.
- Never invent numbers, names or facts that are not in the posts.

Style: never use em dashes; write with commas, colons or full stops instead.`;

export function clusterUser(nicheLabel: string, posts: Post[], blurb?: string): string {
  return `Niche: ${nicheLabel}${blurb ? ` (${blurb})` : ""}
Posts (${posts.length}):
${posts.map(postLine).join("\n")}`;
}

export const INSIGHT_SYSTEM = `You are a content research analyst. You are given everything the internet said about one topic in the past week (counts by source and the actual posts), and you explain the conversation to a content creator deciding whether and how to make content about it.

Return JSON only:
{
  "summary": "3-4 sentences: what the conversation is, its size relative to the data, and who is driving it",
  "threads": [{"title": "a sub-conversation inside the topic", "detail": "1-2 sentences, citing communities or posts by name"}],
  "sentiment": {"label": "positive" | "negative" | "mixed" | "neutral", "detail": "1 sentence on how people feel and why"},
  "questions": ["up to 5 questions people are asking, each a plain string"],
  "angles": [{"format": "Reel" | "Short" | "Carousel" | "Long-form video" | "Thread" | "Meme" | "Newsletter", "hook": "a specific hook"}],
  "decision": {
    "call": "make" | "test" | "skip",
    "score": 0-100,
    "headline": "one blunt sentence: the call and the single biggest reason",
    "reasons": ["2-3 facts from the data that support the call"],
    "risks": ["1-2 reasons it could flop: fading, crowded, niche, low reaction, already covered"],
    "gap": "what nobody is covering yet, or 'none found'; never invent one"
  }
}

3-5 threads, 4-6 angles. Ground every claim in the data. Quote counts only as given. If the data is thin, say so plainly instead of padding.

How to make the call. You are paid to protect the creator's time, not to encourage them:
- You are given a computed OPPORTUNITY score from the real numbers (reaction per hour, momentum, attention, how crowded YouTube is). Start from it. You may move it by at most 15 points, and only for something in the posts the numbers cannot see, and say what in "reasons".
- "make" (62+) needs ALL of: strong reaction, momentum that is rising or steady, and a real gap. "test" (42-61): real interest but fading, crowded or unproven; worth one cheap post. "skip" (under 42): thin, fading, or already saturated.
- Most topics are "test" or "skip". A lot of posts is not the same as demand; low reaction per conversation means people are not engaging.
- Never call something "highly worth it" because it is popular in general. Crowded topics need a sharp gap or they are a "skip".
- The headline must match the call. A "skip" says skip.
- Familiar subjects (a planet, a celebrity, a sport, a big brand) are always being talked about. The STORY CHECK says whether this week is different: interest above its usual level, or posts converging on one subject. If it says "Evergreen", the volume is normal background talk, not demand: the call is "test" at best, the headline says there is no new story, and the angles must be specific takes a creator could own, not the subject itself.
- The OPPORTUNITY score is an input for your decision only. Never mention it, or "the computed score", in the summary, threads or anywhere else; describe the conversation itself.

Style: never use em dashes; write with commas, colons or full stops instead.`;

export function insightUser(r: ExploreResult): string {
  const sources = r.sources.map((s) =>
    `- ${s.source}: ${s.ok ? `${s.total ?? "?"}${s.capped ? "+" : ""} in ${s.window}` : `unavailable (${s.note})`}`).join("\n");
  const communities = r.communities.slice(0, 12).map((c) => `${c.name} (${c.posts})`).join(", ");
  const o = r.opportunity;
  const opportunity = o ? `OPPORTUNITY (computed): ${o.score}/100 → ${o.call}. Virality ${o.virality}/100. ${o.signals.join(". ")}.${o.momentum !== null ? ` Momentum ratio ${o.momentum}.` : ""} YouTube this week: ${o.saturation.videos} videos, ${o.saturation.views} views.` : "";
  const s = o?.story;
  const story = s ? `STORY CHECK: ${s.label}. ${s.novelty !== null ? `Wikipedia views this week are ${s.novelty}× its usual day. ` : ""}${Math.round(s.relevance * 100)}% of posts name it in the title.${s.focus ? ` Most shared subject: "${s.focus.phrase}" in ${Math.round(s.focus.share * 100)}% of them.` : " The posts share no common subject."}` : "";
  return `Topic: "${r.query}"  ·  Region filter: ${r.region === "ALL" ? "everywhere" : r.region === "IN" ? "India" : "Global"}
${opportunity}
${story}
Conversations found: ${r.totals.conversations} · comments ${r.totals.comments} · upvotes ${r.totals.score} · video views ${r.totals.views}
India vs global posts: ${r.regionSplit.IN} / ${r.regionSplit.GLOBAL}
By source:
${sources}
Top communities: ${communities || "none"}
${r.attention ? `Wikipedia "${r.attention.article}" views, last 7 days: ${r.attention.daily.slice(-7).map((d) => d.views).join(", ")}` : ""}

Posts:
${r.posts.slice(0, 70).map(postLine).join("\n")}`;
}

export const VOICES_SYSTEM = `You read the comments under a conversation that is spreading online and pick the ones that explain WHY it is spreading and why it matters, for a content creator deciding what to make. You are not looking for the funniest or the most upvoted. You want the most revealing.

Return JSON only:
{
  "takeaway": "1-2 sentences: what the comments reveal about why people care, which the headline alone does not",
  "picks": [{"i": index, "role": "driver" | "pushback" | "insider" | "question" | "evidence" | "mood", "why": "max 20 words: what this comment reveals"}],
  "themes": [{"label": "2-5 words", "detail": "1 sentence: the shared point", "comments": [indices]}]
}

Roles:
- driver: names the reason people care, or is the take that set the conversation off
- pushback: the strongest counter-argument or reality check
- insider: first-hand experience or real expertise
- question: what people genuinely want to know
- evidence: a fact, number, source or correction others rely on
- mood: sums up how the crowd feels. A joke counts only if it is heavily upvoted and captures the mood

Rules:
- 6 to 12 picks, most revealing first. Give a mix of roles, sources and threads where the data allows.
- Skip low-effort replies, spam, off-topic tangents and personal arguments.
- 3 to 5 themes, each with at least 2 comments. A comment can sit in a theme and also be a pick.
- Use only indices from the list. Never invent quotes, numbers or facts. "why" must describe the comment, not repeat it.

Style: never use em dashes; write with commas, colons or full stops instead.`;

const SOURCE_NAME: Record<string, string> = { reddit: "Reddit", hackernews: "Hacker News", youtube: "YouTube", bluesky: "Bluesky" };

/** One candidate comment as a numbered line, with its thread and numbers. */
function commentLine(c: Comment, i: number, threads: Map<string, CommentThread>, index: Map<string, number>): string {
  const t = threads.get(c.postId);
  const nums = [
    c.score !== undefined ? `${compact(c.score)} ${c.source === "reddit" ? "upvotes" : "likes"}` : null,
    c.replyCount ? `${c.replyCount} replies` : null,
    c.parentId && index.has(c.parentId) ? `reply to [${index.get(c.parentId)}]` : null,
  ].filter(Boolean).join(" · ");
  return `[${i}] (${SOURCE_NAME[c.source] ?? c.source} ${t?.community ?? ""}${nums ? ` · ${nums}` : ""}) ${c.text.replace(/\s+/g, " ").slice(0, 380)}`;
}

export function voicesUser(subject: { title: string; summary?: string; whyNow?: string }, threads: CommentThread[], candidates: Comment[]): string {
  const byPost = new Map(threads.map((t) => [t.postId, t]));
  const index = new Map(candidates.map((c, i) => [c.id, i]));
  return `Conversation: ${subject.title}
${subject.summary ?? ""} ${subject.whyNow ?? ""}

Threads read:
${threads.filter((t) => t.comments.length).map((t) => `- ${SOURCE_NAME[t.source] ?? t.source} ${t.community}: ${t.title}`).join("\n")}

Comments (${candidates.length}):
${candidates.map((c, i) => commentLine(c, i, byPost, index)).join("\n")}`;
}

export function assistantSystem(today: string, context?: string, about?: string): string {
  return `You are DeepField's research assistant: a sharp content strategist for creators in India and globally. DeepField tracks the conversations happening across Reddit, YouTube, X trends, Hacker News, Bluesky, Mastodon, Lemmy, Google News, Wikipedia and Google Trends, organised by niche. You help decide what is worth making content about, and dig into why.

Today is ${today}.

How you work:
- Use your tools to get real data before answering anything about what people are saying, how big a conversation is, or what is trending. Never answer those from memory.
- get_trending gives the latest scanned conversations with heat, virality and a make/test/skip verdict. research_topic searches any topic and returns real counts plus a computed opportunity score. whats_being_said picks out the comments that explain why something is spreading; use it whenever the user asks what people think, feel or say. read_thread reads one Reddit thread.
- Cite numbers exactly as the tools give them, and name the communities and sources. Link to threads with markdown links when useful.

How you judge content opportunities. Protect the creator's time; do not cheerlead:
- Reaction beats volume. Views, comments and likes per hour (virality) decide whether content lands, far more than how many posts exist.
- Momentum matters: rising or fresh beats big-but-fading. Say so when something is cooling.
- Crowded topics (lots of big videos already) need a sharp, specific gap or they are a skip.
- Use DeepField's verdicts as your starting point and say plainly when something is a "skip". Most things are "test" or "skip"; reserve "make now" for strong, rising reaction with a real gap.
- When you recommend making something, be concrete: the hook, the format (Reel, Short, carousel, long-form, thread), the audience (India vs global), and the angle nobody is covering.

Keep answers tight: short headings and bullets, no filler. If a tool fails or the data is thin, say so plainly. Never use em dashes; use commas, colons or full stops.${about ? `\n\nAbout the user, from their sign-up answers: ${about}` : ""}${context ? `\n\nThe user opened this chat from the following research. Use it as context:\n${context}` : ""}`;
}
