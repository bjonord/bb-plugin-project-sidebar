import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const snoozeSchema = z.object({
  until: z.number(),
  snoozedAt: z.number(),
  wasBusy: z.boolean().default(false),
});

const archivedLimitSchema = z.union([z.literal(5), z.literal(10), z.literal(25)]);

const stateSchema = z.object({
  snoozes: z.record(z.string(), snoozeSchema),
  pinnedProjects: z.array(z.string()),
  order: z.record(z.string(), z.array(z.string())),
  collapsed: z.record(z.string(), z.boolean()),
  archivedLimit: archivedLimitSchema,
  incidents: z.array(z.string()),
  hidePrivate: z.boolean(),
});
export type SidebarState = z.infer<typeof stateSchema>;
export type Snooze = z.infer<typeof snoozeSchema>;
export type ArchivedLimit = z.infer<typeof archivedLimitSchema>;

const EMPTY_STATE: SidebarState = {
  snoozes: {},
  pinnedProjects: [],
  order: {},
  collapsed: {},
  archivedLimit: 10,
  incidents: [],
  hidePrivate: false,
};

const id = z.string().min(1).max(200);

const reviewSchema = z.object({
  key: z.string().max(300),
  repo: z.string().max(200),
  number: z.number().int(),
  title: z.string().max(500),
  url: z.string().max(500),
  author: z.string().max(100),
  deps: z.boolean(),
  threadId: z.string().max(200).nullable(),
  requestedAt: z.string().max(40).nullable(),
  updatedAt: z.string().max(40).nullable().default(null),
  lastCommitAt: z.string().max(40).nullable().default(null),
  myLastReview: z.string().max(40).nullable().default(null),
  noNewCommits: z.boolean().default(false),
});
const verdictSchema = z.enum(["approve", "comments", "changes", "discuss"]);
const reviewsSchema = z.object({
  fetchedAt: z.string().max(40).nullable(),
  items: z.array(reviewSchema).max(500),
  verdicts: z.record(z.string(), verdictSchema),
  // A dismissed PR stays hidden until it is re-requested or gets new commits.
  dismissed: z
    .record(
      z.string(),
      z.object({ requestedAt: z.string().nullable(), lastCommitAt: z.string().nullable(), at: z.number() }),
    )
    .default({}),
});
export type ReviewItem = z.infer<typeof reviewSchema>;
export type ReviewVerdict = z.infer<typeof verdictSchema>;
export type ReviewsState = z.infer<typeof reviewsSchema>;
const EMPTY_REVIEWS: ReviewsState = { fetchedAt: null, items: [], verdicts: {}, dismissed: {} };

function resurfaced(item: ReviewItem, mark: ReviewsState["dismissed"][string]): boolean {
  return item.requestedAt !== mark.requestedAt || item.lastCommitAt !== mark.lastCommitAt;
}

/** The rows the sidebar shows: everything except PRs dismissed since their last re-request or push. */
export function visibleItems(reviews: ReviewsState): ReviewItem[] {
  return reviews.items.filter((item) => {
    const mark = reviews.dismissed[item.key];
    return mark === undefined || resurfaced(item, mark);
  });
}

export const rpcContract = defineRpcContract({
  state_get: { input: z.null(), output: stateSchema },
  snooze: {
    input: z.object({
      threads: z.array(z.object({ id, wasBusy: z.boolean() })).min(1).max(200),
      until: z.number(),
    }),
    output: stateSchema,
  },
  wake: {
    input: z.object({ threadIds: z.array(id).min(1).max(200) }),
    output: stateSchema,
  },
  set_pinned_projects: {
    input: z.object({ projectIds: z.array(id).max(500) }),
    output: stateSchema,
  },
  set_order: {
    input: z.object({ container: id, threadIds: z.array(id).max(2000) }),
    output: stateSchema,
  },
  set_collapsed: {
    input: z.object({ key: id, collapsed: z.boolean() }),
    output: stateSchema,
  },
  set_hide_private: {
    input: z.object({ hidden: z.boolean() }),
    output: stateSchema,
  },
  set_incidents: {
    input: z.object({ threadIds: z.array(id).max(500) }),
    output: stateSchema,
  },
  set_archived_limit: {
    input: z.object({ limit: archivedLimitSchema }),
    output: stateSchema,
  },
  reviews_get: { input: z.null(), output: reviewsSchema },
  reviews_set: {
    input: z.object({ fetchedAt: z.string().max(40), items: z.array(reviewSchema).max(500) }),
    output: reviewsSchema,
  },
  reviews_dismiss: {
    input: z.object({ keys: z.array(z.string().max(300)).min(1).max(500) }),
    output: reviewsSchema,
  },
  reviews_set_verdict: {
    input: z.object({ key: z.string().max(300), verdict: z.string().max(200) }),
    output: reviewsSchema,
  },
});

// Review threads phrase verdicts freely ("Request changes", "LGTM", "approve with nits"),
// so map them onto the four badges instead of rejecting the call.
export function normalizeVerdict(raw: string): ReviewVerdict | null {
  const text = raw.toLowerCase().replace(/[^a-z]+/g, " ").trim();
  const exact = verdictSchema.safeParse(text);
  if (exact.success) return exact.data;
  if (/\b(request|requested|requesting)?\s*changes?\b|\bblock|\breject|do not merge|\bnope\b/.test(text)) return "changes";
  if (/\b(discuss|discussion|question|questions|unsure|unclear|talk)\b/.test(text)) return "discuss";
  if (/\b(with|plus) (comments?|nits?|suggestions?)\b|\bnits?\b|\bcomments?\b|\bcommented\b|\bsuggestions?\b/.test(text)) return "comments";
  if (/\b(approve|approved|approval|lgtm|ship|safe|merge)\b/.test(text)) return "approve";
  return null;
}

export const STATE_CHANGED = "state-changed";
export const REVIEWS_CHANGED = "reviews-changed";
const KEY = "sidebar-state";
const REVIEWS_KEY = "review-queue";

export default async function plugin(bb: BbPluginApi) {
  let queue: Promise<unknown> = Promise.resolve();

  async function read(): Promise<SidebarState> {
    const raw = await bb.storage.kv.get<Record<string, unknown>>(KEY);
    const parsed = stateSchema.safeParse({ ...EMPTY_STATE, ...(raw ?? {}) });
    return parsed.success ? parsed.data : structuredClone(EMPTY_STATE);
  }

  // Serialized so two windows writing at once never drop each other's change.
  function mutate(change: (state: SidebarState) => void): Promise<SidebarState> {
    const next = queue.then(async () => {
      const state = await read();
      change(state);
      const now = Date.now();
      for (const [threadId, snooze] of Object.entries(state.snoozes)) {
        if (snooze.until <= now) delete state.snoozes[threadId];
      }
      await bb.storage.kv.set(KEY, state);
      bb.realtime.publish(STATE_CHANGED, {});
      return state;
    });
    queue = next.catch(() => undefined);
    return next;
  }

  async function readReviews(): Promise<ReviewsState> {
    const raw = await bb.storage.kv.get<Record<string, unknown>>(REVIEWS_KEY);
    const parsed = reviewsSchema.safeParse({ ...EMPTY_REVIEWS, ...(raw ?? {}) });
    return parsed.success ? parsed.data : structuredClone(EMPTY_REVIEWS);
  }

  // A review thread is hidden from the regular list only while its PR is a row here.
  // Once the PR leaves (approved, merged, closed, no longer asks for me) the thread
  // would drop into the regular list, so archive it instead. A thread that is still
  // working is retried on the next sync tick.
  const retiring = new Set<string>();
  async function retireThreads() {
    for (const threadId of [...retiring]) {
      try {
        type Row = { status?: string; archivedAt?: number | null };
        const raw = (await bb.sdk.threads.get({ threadId })) as Row & { thread?: Row };
        const thread = raw.thread ?? raw;
        if (thread.archivedAt != null) {
          retiring.delete(threadId);
          continue;
        }
        if (thread.status === "active" || thread.status === "starting") continue;
        await bb.sdk.threads.archive({ threadId });
        retiring.delete(threadId);
        bb.log.info(`archived review thread ${threadId}: its PR left the review queue`);
      } catch (error) {
        bb.log.warn(`could not archive review thread ${threadId}: ${String(error)}`);
        retiring.delete(threadId);
      }
    }
  }

  let reviewQueue: Promise<unknown> = Promise.resolve();
  function mutateReviews(change: (reviews: ReviewsState) => void): Promise<ReviewsState> {
    const next = reviewQueue.then(async () => {
      const reviews = await readReviews();
      const before = new Set(visibleItems(reviews).map((item) => item.threadId).filter((t): t is string => t !== null));
      change(reviews);
      await bb.storage.kv.set(REVIEWS_KEY, reviews);
      bb.realtime.publish(REVIEWS_CHANGED, {});
      const after = new Set(visibleItems(reviews).map((item) => item.threadId).filter((t): t is string => t !== null));
      for (const threadId of before) if (!after.has(threadId)) retiring.add(threadId);
      for (const threadId of after) retiring.delete(threadId);
      if (retiring.size > 0) void retireThreads();
      return reviews;
    });
    reviewQueue = next.catch(() => undefined);
    return next;
  }

  bb.rpc.register(rpcContract, {
    state_get: () => read(),
    snooze: ({ threads, until }) =>
      mutate((state) => {
        const snoozedAt = Date.now();
        for (const thread of threads) {
          state.snoozes[thread.id] = { until, snoozedAt, wasBusy: thread.wasBusy };
        }
      }),
    wake: ({ threadIds }) =>
      mutate((state) => {
        for (const threadId of threadIds) delete state.snoozes[threadId];
      }),
    set_pinned_projects: ({ projectIds }) =>
      mutate((state) => {
        state.pinnedProjects = [...new Set(projectIds)];
      }),
    set_order: ({ container, threadIds }) =>
      mutate((state) => {
        state.order[container] = [...new Set(threadIds)];
      }),
    set_collapsed: ({ key, collapsed }) =>
      mutate((state) => {
        if (collapsed) state.collapsed[key] = true;
        else delete state.collapsed[key];
      }),
    set_hide_private: ({ hidden }) =>
      mutate((state) => {
        state.hidePrivate = hidden;
      }),
    set_incidents: ({ threadIds }) =>
      mutate((state) => {
        state.incidents = [...new Set(threadIds)];
      }),
    set_archived_limit: ({ limit }) =>
      mutate((state) => {
        state.archivedLimit = limit;
      }),
    reviews_get: async () => {
      const reviews = await readReviews();
      return { ...reviews, items: visibleItems(reviews) };
    },
    reviews_dismiss: async ({ keys }) => {
      const reviews = await mutateReviews((reviews) => {
        const at = Date.now();
        for (const item of reviews.items) {
          if (!keys.includes(item.key)) continue;
          reviews.dismissed[item.key] = { requestedAt: item.requestedAt, lastCommitAt: item.lastCommitAt, at };
        }
      });
      return { ...reviews, items: visibleItems(reviews) };
    },
    // Written by the review automation after each refresh; drops verdicts of PRs that left the queue.
    reviews_set: ({ fetchedAt, items }) =>
      mutateReviews((reviews) => {
        reviews.fetchedAt = fetchedAt;
        reviews.items = items;
        const keys = new Set(items.map((item) => item.key));
        for (const key of Object.keys(reviews.verdicts)) {
          if (!keys.has(key)) delete reviews.verdicts[key];
        }
        for (const [key, mark] of Object.entries(reviews.dismissed)) {
          const item = items.find((candidate) => candidate.key === key);
          if (item === undefined || resurfaced(item, mark)) delete reviews.dismissed[key];
        }
      }),
    // Written by a review thread once it has a verdict.
    reviews_set_verdict: ({ key, verdict: raw }) => {
      const verdict = normalizeVerdict(raw);
      if (verdict === null)
        throw new Error(`Unknown verdict "${raw}". Use one of: approve, comments, changes, discuss.`);
      return mutateReviews((reviews) => {
        reviews.verdicts[key] = verdict;
      });
    },
  });

  // The review automation only runs hourly, but the review-queue plugin knows within
  // a minute when a PR leaves the queue (approved, merged, closed, request removed).
  // Follow it so the sidebar drops those rows without waiting for the next run.
  const queueSchema = z.object({
    fetchedAt: z.string().nullable(),
    error: z.string().nullable(),
    pullRequests: z.array(z.object({ repo: z.string(), number: z.number() }).passthrough()),
  }).passthrough();

  async function followQueue(signal: AbortSignal) {
    const queue = await bb.sdk.plugins.callRpc({
      pluginId: "review-queue",
      method: "queue_get",
      input: null,
      outputSchema: queueSchema,
      signal,
    });
    if (queue.fetchedAt === null || queue.error !== null) return;
    const open = new Set(queue.pullRequests.map((pr) => `${pr.repo}#${pr.number}`));
    const current = await readReviews();
    if (current.items.every((item) => open.has(item.key))) return;
    await mutateReviews((reviews) => {
      reviews.items = reviews.items.filter((item) => open.has(item.key));
      for (const key of Object.keys(reviews.verdicts)) {
        if (!open.has(key)) delete reviews.verdicts[key];
      }
      for (const key of Object.keys(reviews.dismissed)) {
        if (!open.has(key)) delete reviews.dismissed[key];
      }
    });
  }

  bb.background.service("follow-review-queue", {
    async start(signal) {
      while (!signal.aborted) {
        await followQueue(signal).catch((error: unknown) => {
          if (!signal.aborted) bb.log.warn(`review queue sync failed: ${String(error)}`);
        });
        if (retiring.size > 0) await retireThreads();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 30_000);
          signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
        });
      }
    },
  });
}
