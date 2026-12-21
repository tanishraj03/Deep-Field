import { backgroundModel } from "@/lib/ai/models";
import { getUser, isAdmin, keysFor, type User } from "@/lib/auth/users";
import { sign, unsign } from "@/lib/auth/session";
import { config } from "@/lib/config";
import { envKeys, runWithKeys } from "@/lib/keys";
import { NICHE_BY_ID, NICHES, nicheLabel } from "@/lib/niches";
import { getPlatform } from "@/lib/platform";
import { scanKey, scanNiche, scanSignals, SIGNALS_KEY } from "@/lib/pulse/scan";
import { store } from "@/lib/store";

/**
 * Scans that run on the server, so they finish even if you leave the page
 * or close the tab.
 *
 * One niche fits in a serverless request; twenty don't. So a scan is a job,
 * kept in the store (scanjob:<uid>), worked one item per request: each step
 * scans one niche, records it, then starts the next step itself. The chain is
 * authorised by a signed, short-lived token naming the job and its owner,
 * and every step runs with that owner's keys, as a scan started from the
 * page always has.
 *
 * Vercel's recursion protection stops a chain of a function calling its own
 * site after ~4 hops from the request that began it (HTTP 508), so a chain
 * alone never finishes 21 items. Any request from outside carries a stalled
 * job on with a fresh chain (resume): the GitHub workflow calls the daily
 * route every minute while scans run, and an open page's progress poll does
 * the same for its owner's scan.
 */

export interface JobItem { id: string; label: string }
export interface JobResult extends JobItem { ok: boolean; detail: string }

export interface ScanJob {
  id: string;
  uid: string;
  items: JobItem[];
  results: JobResult[];
  status: "running" | "done";
  startedAt: string;
  updatedAt: string;
  /** This site's address, for starting each next step. */
  origin: string;
  /** Diagnostics: when the latest step began and on which item, and why the last step couldn't be started. */
  stepStartedAt?: string;
  stepItem?: string;
  kickError?: string;
}

const jobKey = (uid: string) => `scanjob:${uid}`;

/**
 * The daily scan's job: run on the server's own keys, not anyone's account,
 * and not held back by the per-niche cooldown, like the scheduler always was.
 */
export const SYSTEM_UID = "system";
/** A step that hasn't reported back in this long has died (a crash or a time limit): the job can be resumed. */
export const STALL_MS = 6 * 60_000;

/**
 * Stalled: the next step couldn't be started (kickError: Vercel's recursion
 * protection answers 508 once a chain of steps has run ~4 hops from the
 * request that began it), or nothing has reported back in STALL_MS.
 * Either way, any request from outside the chain can carry it on (resume).
 */
export const isStalled = (j: ScanJob) => j.status === "running" && (!!j.kickError || Date.now() - Date.parse(j.updatedAt) > STALL_MS);

/**
 * A step gives up on its item after this long and moves on to the next. A
 * request may run 300 s in all (maxDuration on /api/scan/step); a niche
 * usually takes 2–4 minutes, but a slow source or a rate-limited AI call can
 * push it past 300 s, and a step killed by the time limit never starts the
 * next one, so the whole scan would stop there.
 */
const STEP_BUDGET_MS = 230_000;
/** The daily cron's watchdog resumes stalled scans started within this long. */
const RESUME_WITHIN_MS = 24 * 60 * 60_000;

/**
 * Where the steps are sent. The public production address whenever there is
 * one: a request's own origin can be a deployment-specific URL (Vercel Cron
 * calls those), and Vercel puts those behind its login wall, so a step sent
 * there never arrives and the scan never starts.
 */
export function siteOrigin(fallback: string): string {
  const prod = process.env.VERCEL_ENV === "production" ? process.env.VERCEL_PROJECT_PRODUCTION_URL : undefined;
  return prod ? `https://${prod}` : fallback;
}

export async function getJob(uid: string): Promise<ScanJob | null> {
  return (await store.get<ScanJob>(jobKey(uid)).catch(() => null))?.value ?? null;
}

/** Can this person start a scan right now? An error to show them, or null. */
export async function scanBlocked(user: User): Promise<{ error: string; needsKey?: boolean } | null> {
  if (!isAdmin(user) && !(await getPlatform()).userScans) {
    return { error: "Scans refresh automatically once a day right now, so there's nothing to run." };
  }
  const keys = await keysFor(user);
  if (!runWithKeys(keys, () => backgroundModel())) return { error: "Add a free Gemini or Groq key in Keys to run scans.", needsKey: true };
  return null;
}

/**
 * Start a scan of these niches (and the cross-internet signals), or carry on
 * with the one already running. A stalled job picks up where it stopped.
 */
export async function startJob(user: User, niches: string[], signals: boolean, requestOrigin: string): Promise<ScanJob> {
  const origin = siteOrigin(requestOrigin);
  const current = await getJob(user.id);
  if (current?.status === "running" && !isStalled(current)) return current;
  if (current && isStalled(current)) return resume(current, origin);
  const items: JobItem[] = [
    ...(signals ? [{ id: "signals", label: "Spiking searches & pages" }] : []),
    ...niches.filter((n) => NICHE_BY_ID.has(n)).map((n) => ({ id: n, label: nicheLabel(n) })),
  ];
  const now = new Date().toISOString();
  const job: ScanJob = { id: crypto.randomUUID(), uid: user.id, items, results: [], status: items.length ? "running" : "done", startedAt: now, updatedAt: now, origin };
  await store.set(jobKey(user.id), job);
  if (items.length) await kick(job);
  return job;
}

/** Start the daily scan of every niche and the signals, unless one is already running. */
export async function startSystemJob(requestOrigin: string): Promise<ScanJob> {
  const origin = siteOrigin(requestOrigin);
  const current = await getJob(SYSTEM_UID);
  if (current?.status === "running" && !isStalled(current)) return current;
  const now = new Date().toISOString();
  const items: JobItem[] = [{ id: "signals", label: "Spiking searches & pages" }, ...NICHES.map((n) => ({ id: n.id, label: n.label }))];
  const job: ScanJob = { id: crypto.randomUUID(), uid: SYSTEM_UID, items, results: [], status: "running", startedAt: now, updatedAt: now, origin };
  await store.set(jobKey(SYSTEM_UID), job);
  await kick(job);
  return job;
}

/** Carry on with a stalled job from the item it stopped at. */
export async function resume(job: ScanJob, requestOrigin: string): Promise<ScanJob> {
  const origin = siteOrigin(requestOrigin);
  const resumed = { ...job, origin, updatedAt: new Date().toISOString(), kickError: undefined };
  await store.set(jobKey(job.uid), resumed);
  await kick(resumed);
  return resumed;
}

/**
 * The watchdog: resume every scan that stalled in the last day, with no one
 * needing to press anything. The daily cron calls it on each wake.
 */
export async function resumeStalled(requestOrigin: string): Promise<{ resumed: number; running: number }> {
  const origin = siteOrigin(requestOrigin);
  const jobs = (await store.list<ScanJob>("scanjob:")).map((d) => d.value)
    .filter((j) => j?.status === "running" && Date.now() - Date.parse(j.startedAt) < RESUME_WITHIN_MS);
  const stalled = jobs.filter(isStalled);
  await Promise.all(stalled.map((j) => resume(j, origin)));
  return { resumed: stalled.length, running: jobs.length };
}

/**
 * Start the job's next step: a request to this same site, answered at once,
 * worked in the background. Tried twice, since a missed start stalls the job.
 */
async function kick(job: ScanJob): Promise<void> {
  const token = sign({ jid: job.id, uid: job.uid, exp: Date.now() + 2 * 60 * 60_000 });
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(`${job.origin}/api/scan/step`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (res?.status === 202) return;
    const why = `${res ? `HTTP ${res.status}` : "no answer"} from ${job.origin} at ${new Date().toISOString()}`;
    console.error(`Scan step for job ${job.id} not started: ${why}`);
    if (attempt === 1) {
      // Still not started: the job stalls, and the watchdog or the page's
      // "Resume scan" picks it up. Note why on the job, where it can be read.
      const latest = await getJob(job.uid).catch(() => null);
      if (latest?.id === job.id) await store.set(jobKey(job.uid), { ...latest, kickError: why }).catch(() => {});
    }
  }
}

/**
 * A step starts another item in the same request only this early, so that
 * item still has ~190 s before the request's 300 s limit (budgetLeft).
 */
const SAME_STEP_WINDOW_MS = 90_000;
/** What an item may take: STEP_BUDGET_MS, or less when it is a later item in the same request. */
const budgetLeft = (stepStart: number) => Math.min(STEP_BUDGET_MS, 280_000 - (Date.now() - stepStart));

/** Scan one item, but give up after `budget` ms so the step can still record it and go on. */
async function scanWithinBudget(id: string, opts: { ignoreCooldown: boolean }, budget = STEP_BUDGET_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("took too long, skipped this time")), budget);
  });
  try {
    return await Promise.race([scanItem(id, opts), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Who a step is for, from its token: null when it's forged or expired. */
export function readStepToken(header: string | null): { jid: string; uid: string } | null {
  const t = unsign<{ jid: string; uid: string; exp: number }>(header?.replace(/^Bearer /, ""));
  return t && t.exp > Date.now() ? { jid: t.jid, uid: t.uid } : null;
}

/** Scan one item, as the cooldown allows. Shared by the job steps and the scheduler's /api/scan. */
export async function scanItem(id: string, opts: { ignoreCooldown: boolean }): Promise<{ ok: boolean; detail: string; skipped?: boolean }> {
  const key = id === "signals" ? SIGNALS_KEY : scanKey(id);
  if (!opts.ignoreCooldown) {
    const last = await store.get(key);
    const age = last ? Date.now() - Date.parse(last.updatedAt) : Infinity;
    if (age < config.scan.cooldownMs) return { ok: true, skipped: true, detail: "already fresh" };
  }
  if (id === "signals") {
    const s = await scanSignals();
    return { ok: true, detail: `${s.signals.length} signals` };
  }
  const s = await scanNiche(id);
  return { ok: true, detail: `${s.topics.length} topics` };
}

/** One step: scan the job's next item with its owner's keys, record it, and start the step after. */
export async function runStep(jid: string, uid: string, stepStart = Date.now()): Promise<void> {
  const job = await getJob(uid);
  if (!job || job.id !== jid || job.status !== "running") return;
  const item = job.items[job.results.length];
  if (!item) {
    await store.set(jobKey(uid), { ...job, status: "done", updatedAt: new Date().toISOString() });
    return;
  }
  // Mark the step as begun: if it then dies without a result, the job shows
  // it got this far (a step that never started has no stepStartedAt for its item).
  await store.set(jobKey(uid), { ...job, stepStartedAt: new Date().toISOString(), stepItem: item.id }).catch(() => {});
  // Whatever goes wrong with this item, record it and go on to the next:
  // a step that ends without calling finish() stops the whole scan.
  let result: JobResult;
  try {
    if (uid === SYSTEM_UID) {
      const r = await runWithKeys(envKeys(), () => scanWithinBudget(item.id, { ignoreCooldown: true }, budgetLeft(stepStart)));
      result = { ...item, ok: r.ok, detail: r.detail };
    } else {
      const user = await getUser(uid);
      if (!user || user.suspended) {
        result = { ...item, ok: false, detail: "account not available" };
      } else {
        const blocked = await scanBlocked(user);
        if (blocked) {
          // Same answer for every item that follows: end the job here.
          const results = [...job.results, { ...item, ok: false, detail: blocked.error }];
          await store.set(jobKey(uid), { ...job, results, status: "done", updatedAt: new Date().toISOString() });
          return;
        }
        const r = await runWithKeys(await keysFor(user), () => scanWithinBudget(item.id, { ignoreCooldown: false }, budgetLeft(stepStart)));
        result = { ...item, ok: r.ok, detail: r.detail };
      }
    }
  } catch (e) {
    result = { ...item, ok: false, detail: (e as Error).message.slice(0, 160) };
  }
  const next = await finish(jid, uid, result);
  if (next?.status !== "running") return;
  // Time left in this request: take the next item here rather than spend
  // one of the chain's few hops on it (Vercel allows ~4; see the top).
  if (Date.now() - stepStart < SAME_STEP_WINDOW_MS) return runStep(jid, uid, stepStart);
  await kick(next);
}

/** Record one item's result, or close the job. Returns the job as saved, or null if it was replaced. */
async function finish(jid: string, uid: string, result: JobResult): Promise<ScanJob | null> {
  // Re-read in case the job was replaced while this item scanned.
  const latest = await getJob(uid);
  if (!latest || latest.id !== jid) return null;
  const results = [...latest.results, result];
  const next: ScanJob = { ...latest, results, status: results.length >= latest.items.length ? "done" : "running", updatedAt: new Date().toISOString() };
  await store.set(jobKey(uid), next);
  return next;
}
