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
});

export const STATE_CHANGED = "state-changed";
const KEY = "sidebar-state";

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
  });
}
