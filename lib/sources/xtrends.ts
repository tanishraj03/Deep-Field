import { guessNiche } from "@/lib/niches";
import type { Signal } from "@/lib/types";
import { compact, decodeEntities } from "@/lib/utils";
import { getText } from "./http";

/**
 * What is trending on X, read from getdaytrends.com, a public tracker of
 * X's trending list per country. X's own API has no free read access, and
 * scraping X directly breaks its terms; this reads one public page per
 * region, which the site's robots.txt does not restrict.
 *
 * Each trend has its position, X's post count when X shows one, and an
 * 8-hour sparkline of its position, from which we read whether it is
 * climbing and how long it has been on the list.
 */

const PAGES = { IN: "https://getdaytrends.com/india/", GLOBAL: "https://getdaytrends.com/" } as const;

/** The sparkline spans 8 hours across 140 units; y runs 0 (top of the list) to 50. */
const SPARK_W = 140;
const SPARK_HOURS = 8;

/** "53.5K tweets" → 53500. */
function tweets(s: string | undefined): number | undefined {
  const m = s && /([\d.,]+)\s*([KM]?)\s*tweets/i.exec(s);
  if (!m) return undefined;
  const n = Number(m[1].replace(/,/g, ""));
  return Math.round(n * (m[2].toUpperCase() === "M" ? 1e6 : m[2].toUpperCase() === "K" ? 1e3 : 1));
}

/** From the sparkline: hours on the list, and whether its last move was up the list. */
function spark(row: string): { hoursOn?: number; rising?: boolean } {
  const lines = [...row.matchAll(/<polyline points="([^"]+)"/g)].map((m) => m[1].trim()).filter(Boolean);
  const pts = (lines.at(-1) ?? "").split(/\s+/).map((p) => p.split(",").map(Number)).filter((p) => p.length === 2 && p.every(Number.isFinite));
  if (!pts.length) return {};
  const hoursOn = Math.round(((SPARK_W - pts[0][0]) / SPARK_W) * SPARK_HOURS * 10) / 10;
  const rising = pts.length >= 2 ? pts.at(-1)![1] < pts.at(-2)![1] : undefined;
  return { hoursOn, rising };
}

export async function trending(region: "IN" | "GLOBAL", limit = 25): Promise<Signal[]> {
  const page = await getText(PAGES[region], {
    headers: { Accept: "text/html", "User-Agent": "Mozilla/5.0 (compatible; DeepField/2.0; personal research)" },
  });
  // The live list is the "trends" tables (top 15, then the rest collapsed);
  // the "top" tables further down are historical records.
  const tables = [...page.matchAll(/<table class="[^"]*\btrends\b[^"]*"[^>]*>([\s\S]*?)<\/table>/g)].map((m) => m[1]).join("");
  const seen = new Set<string>();
  const rows: { name: string; volume?: number; hoursOn?: number; rising?: boolean }[] = [];
  for (const [row] of tables.matchAll(/<tr[\s\S]*?<\/tr>/g)) {
    const name = /class="main"[^>]*>\s*<a [^>]*>([^<]+)<\/a>/.exec(row)?.[1];
    if (!name) continue;
    const clean = decodeEntities(name).trim();
    if (seen.has(clean)) continue;
    seen.add(clean);
    rows.push({ name: clean, volume: tweets(/class="desc"[\s\S]*?<\/div>/.exec(row)?.[0]), ...spark(row) });
  }
  const where = region === "IN" ? " in India" : " worldwide";
  return rows.slice(0, limit).map((r, i) => ({
    id: `x:${region}:${r.name.toLowerCase()}`,
    source: "x" as const,
    title: r.name,
    url: `https://x.com/search?q=${encodeURIComponent(r.name)}&src=trend_click`,
    region,
    measure: `#${i + 1} trending on X${where}${r.volume ? `, ${compact(r.volume)} posts` : ""}${r.rising ? ", climbing" : ""}`,
    value: limit - i,
    volume: r.volume,
    rising: r.rising,
    hoursOn: r.hoursOn,
    niche: guessNiche(trendQuery(r.name)),
  }));
}

/** "#IPLAuction2027" → "IPL Auction 2027": what people would type to mention it. */
export function trendQuery(name: string): string {
  return name.replace(/^#/, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([A-Za-z])(\d)/g, "$1 $2")
    .replace(/_/g, " ")
    .trim();
}
