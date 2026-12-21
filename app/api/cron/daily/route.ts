import { NextResponse, type NextRequest } from "next/server";
import { isCron } from "@/lib/auth";
import { resumeStalled, startSystemJob } from "@/lib/scan-jobs";
import { claimDue } from "@/lib/schedule";

export const dynamic = "force-dynamic";

/**
 * Vercel Cron (vercel.json, "30 3 * * *" = 9:00 IST) only promises the hour on
 * the Hobby plan: it can fire anywhere from 8:30 to 9:29 IST. A wake up to
 * this early still counts for the 9:00 scan, so it isn't skipped for the day.
 */
const VERCEL_CRON_EARLY_MINUTES = 30;

/**
 * The daily scan's trigger, called by Vercel Cron (vercel.json) and by the
 * GitHub workflow as a backup, both with CRON_SECRET. Whichever comes first
 * at or after the hour set in the admin dashboard starts the scan; the other
 * finds the day already claimed. The scan itself runs as a server-side job
 * (lib/scan-jobs.ts), one niche per request, on the server's own keys.
 * ?force=1 (the workflow's manual run) skips the schedule check.
 *
 * Every wake also resumes any scan, the daily one or someone's own, that
 * stalled partway in the last day. Vercel stops a scan's chain of steps
 * every few niches (lib/scan-jobs.ts), so vercel.json also schedules this
 * route ~14 more times between 9 and 12:30 IST (?pump=n only makes each
 * entry distinct): each is a once-a-day cron the Hobby plan allows, firing
 * at a random minute in its hour, and each carries the scan on.
 */
export async function GET(req: NextRequest) {
  if (!isCron(req)) return NextResponse.json({ ok: false, error: "Not found." }, { status: 404 });
  const force = req.nextUrl.searchParams.get("force") === "1";
  const fromVercel = (req.headers.get("user-agent") ?? "").startsWith("vercel-cron");
  const claim = force ? { due: true, reason: "Run by hand." } : await claimDue(Date.now(), fromVercel ? VERCEL_CRON_EARLY_MINUTES : 0);
  const job = claim.due ? await startSystemJob(req.nextUrl.origin) : null;
  const { resumed, running } = await resumeStalled(req.nextUrl.origin).catch((e) => {
    console.error("Resuming stalled scans failed:", e);
    return { resumed: 0, running: 0 };
  });
  // `running` tells the GitHub workflow whether to keep calling (it carries
  // scans past Vercel's ~4-hop chain limit; see lib/scan-jobs.ts).
  return NextResponse.json({
    ok: true, started: !!job, reason: claim.reason, resumed, running,
    ...(job && { job: { id: job.id, items: job.items.length } }),
  });
}
