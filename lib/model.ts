import type {
  PluginSidebarProject,
  PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import type { SidebarState, Snooze } from "../server";

export type SnoozeChoice = "1h" | "tomorrow" | "monday" | "1w";

export const SNOOZE_CHOICES: readonly { id: SnoozeChoice; label: string }[] = [
  { id: "1h", label: "1 hour" },
  { id: "tomorrow", label: "Tomorrow" },
  { id: "monday", label: "Monday" },
  { id: "1w", label: "1 week" },
];

const MORNING_HOUR = 9;
const LATE_NIGHT_END_HOUR = 5;

export function snoozeUntil(choice: SnoozeChoice, now = new Date()): number {
  if (choice === "1h") return now.getTime() + 60 * 60 * 1000;
  const date = new Date(now);
  if (choice === "monday") {
    // The next Monday 09:00 still ahead, so Monday before 09:00 means today.
    const daysAhead = (1 - now.getDay() + 7) % 7;
    date.setDate(date.getDate() + daysAhead);
    date.setHours(MORNING_HOUR, 0, 0, 0);
    if (date.getTime() <= now.getTime()) date.setDate(date.getDate() + 7);
    return date.getTime();
  }
  // Before 05:00, "tomorrow" means the coming morning, not the day after.
  const sameMorning = choice === "tomorrow" && now.getHours() < LATE_NIGHT_END_HOUR;
  date.setDate(date.getDate() + (sameMorning ? 0 : choice === "tomorrow" ? 1 : 7));
  date.setHours(MORNING_HOUR, 0, 0, 0);
  return date.getTime();
}

export function formatSnoozeUntil(until: number, now = Date.now()): string {
  const date = new Date(until);
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const today = new Date(now);
  const sameDay = date.toDateString() === today.toDateString();
  if (sameDay) return time;
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (date.toDateString() === tomorrow.toDateString()) return `Tomorrow ${time}`;
  return `${date.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })} ${time}`;
}

export function isBusy(thread: Pick<PluginSidebarThread, "status">): boolean {
  return thread.status === "starting" || thread.status === "active" || thread.status === "stopping";
}

export function needsAttention(thread: PluginSidebarThread): boolean {
  return (
    thread.hasPendingInteraction ||
    thread.indicator === "waiting-for-input" ||
    thread.indicator === "unread-error" ||
    thread.indicator === "queued-failed"
  );
}

/**
 * True when something happened after the snooze that should bring the thread
 * back: the user sent a message or the agent started work (idle to busy), the
 * agent posted an update (attention time moved), or it needs the user.
 */
export function hasWakeSignal(
  thread: PluginSidebarThread,
  snooze: Snooze,
  descendants: readonly PluginSidebarThread[],
): boolean {
  if (thread.latestAttentionAt > snooze.snoozedAt) return true;
  if (!snooze.wasBusy && isBusy(thread)) return true;
  if (thread.queuedWork !== "none") return true;
  if (thread.hasPendingInteraction) return true;
  return descendants.some((child) => child.hasPendingInteraction);
}

export type ThreadNode = {
  thread: PluginSidebarThread;
  children: ThreadNode[];
};

export type WorkspaceGroup = {
  kind: "workspace";
  key: string;
  label: string;
  nodes: ThreadNode[];
};

export type ProjectEntry = ThreadNode | WorkspaceGroup;

export type ProjectGroup = {
  project: PluginSidebarProject;
  pinned: boolean;
  entries: ProjectEntry[];
  threadCount: number;
};

export type SidebarModel = {
  incidentThreads: ThreadNode[];
  /** Active private threads, counted whether or not they are hidden. */
  privateCount: number;
  pinnedThreads: ThreadNode[];
  projects: ProjectGroup[];
  snoozed: { thread: PluginSidebarThread; snooze: Snooze }[];
  attention: PluginSidebarThread[];
  /** Snoozes the client should clear because a wake signal arrived. */
  toWake: string[];
};

export function sinksToBottom(project: PluginSidebarProject): boolean {
  return project.isPersonal || project.name.trim().toLowerCase() === "private";
}

export const projectContainer = (projectId: string) => `project:${projectId}`;
export const workspaceContainer = (environmentId: string) => `ws:${environmentId}`;
export const childContainer = (threadId: string) => `children:${threadId}`;
export const PINNED_CONTAINER = "pinned";
export const INCIDENT_CONTAINER = "incident";

function sortByOrder<T>(
  items: T[],
  order: readonly string[] | undefined,
  idOf: (item: T) => string,
  fallback: (a: T, b: T) => number,
): T[] {
  const rank = new Map((order ?? []).map((id, index) => [id, index]));
  return [...items].sort((a, b) => {
    const ra = rank.get(idOf(a));
    const rb = rank.get(idOf(b));
    if (ra === undefined && rb === undefined) return fallback(a, b);
    if (ra === undefined) return -1;
    if (rb === undefined) return 1;
    return ra - rb;
  });
}

const newestFirst = (a: ThreadNode, b: ThreadNode) => b.thread.createdAt - a.thread.createdAt;

export function descendantsOf(
  threadId: string,
  childrenByParent: ReadonlyMap<string, PluginSidebarThread[]>,
): PluginSidebarThread[] {
  const out: PluginSidebarThread[] = [];
  const stack = [...(childrenByParent.get(threadId) ?? [])];
  while (stack.length > 0) {
    const next = stack.pop()!;
    out.push(next);
    stack.push(...(childrenByParent.get(next.id) ?? []));
  }
  return out;
}

export function buildModel(input: {
  threads: readonly PluginSidebarThread[];
  projects: readonly PluginSidebarProject[];
  state: SidebarState;
  now: number;
  /** Threads shown in the review requests section instead of under their project. */
  reviewThreadIds?: ReadonlySet<string>;
}): SidebarModel {
  const { state, now } = input;
  const reviewThreadIds = input.reviewThreadIds ?? new Set<string>();
  const privateProjectIds = new Set(input.projects.filter(sinksToBottom).map((p) => p.id));
  const active = input.threads.filter((t) => !t.isHidden && !t.isArchived && !reviewThreadIds.has(t.id));
  const privateCount = active.filter((t) => privateProjectIds.has(t.projectId)).length;
  const visible = state.hidePrivate ? active.filter((t) => !privateProjectIds.has(t.projectId)) : active;
  const byId = new Map(visible.map((t) => [t.id, t]));

  const childrenByParent = new Map<string, PluginSidebarThread[]>();
  const incidentIds = new Set(state.incidents.filter((id) => byId.has(id)));
  for (const thread of visible) {
    if (incidentIds.has(thread.id)) continue;
    if (thread.parentThreadId === null || !byId.has(thread.parentThreadId)) continue;
    const list = childrenByParent.get(thread.parentThreadId) ?? [];
    list.push(thread);
    childrenByParent.set(thread.parentThreadId, list);
  }

  const snoozed: SidebarModel["snoozed"] = [];
  const toWake: string[] = [];
  const hiddenRoots = new Set<string>();
  for (const [threadId, snooze] of Object.entries(state.snoozes)) {
    const thread = byId.get(threadId);
    if (thread === undefined || snooze.until <= now) continue;
    if (hasWakeSignal(thread, snooze, descendantsOf(threadId, childrenByParent))) {
      toWake.push(threadId);
      continue;
    }
    snoozed.push({ thread, snooze });
    hiddenRoots.add(threadId);
  }
  snoozed.sort((a, b) => a.snooze.until - b.snooze.until);

  const buildNode = (thread: PluginSidebarThread): ThreadNode | null => {
    if (hiddenRoots.has(thread.id)) return null;
    const children = (childrenByParent.get(thread.id) ?? [])
      .map(buildNode)
      .filter((node): node is ThreadNode => node !== null);
    return {
      thread,
      children: sortByOrder(children, state.order[childContainer(thread.id)], (n) => n.thread.id, newestFirst),
    };
  };

  const roots = visible.filter(
    (t) => !incidentIds.has(t.id) && (t.parentThreadId === null || !byId.has(t.parentThreadId)),
  );

  const incidentThreads = state.incidents
    .filter((id) => incidentIds.has(id))
    .map((id) => buildNode(byId.get(id)!))
    .filter((n): n is ThreadNode => n !== null);

  const pinnedThreads = sortByOrder(
    roots.filter((t) => t.isPinned).map(buildNode).filter((n): n is ThreadNode => n !== null),
    state.order[PINNED_CONTAINER],
    (n) => n.thread.id,
    (a, b) => (a.thread.pinnedAt ?? 0) - (b.thread.pinnedAt ?? 0),
  );

  const rootsByProject = new Map<string, ThreadNode[]>();
  for (const thread of roots) {
    if (thread.isPinned) continue;
    const node = buildNode(thread);
    if (node === null) continue;
    const list = rootsByProject.get(thread.projectId) ?? [];
    list.push(node);
    rootsByProject.set(thread.projectId, list);
  }

  const pinnedProjects = state.pinnedProjects;
  const pinnedRank = new Map(pinnedProjects.map((id, index) => [id, index]));
  const projects: ProjectGroup[] = [];
  for (const project of input.projects) {
    if (state.hidePrivate && privateProjectIds.has(project.id)) continue;
    const nodes = rootsByProject.get(project.id) ?? [];
    const pinned = pinnedRank.has(project.id);
    if (nodes.length === 0 && !pinned) continue;

    // Threads sharing one worktree sit together under that workspace.
    const byEnvironment = new Map<string, ThreadNode[]>();
    for (const node of nodes) {
      const env = node.thread.environment;
      if (env?.id == null || env.isWorktree !== true) continue;
      const list = byEnvironment.get(env.id) ?? [];
      list.push(node);
      byEnvironment.set(env.id, list);
    }
    const entries: ProjectEntry[] = [];
    const placedWorkspace = new Set<string>();
    for (const node of nodes) {
      const env = node.thread.environment;
      const shared = env?.id != null ? byEnvironment.get(env.id) : undefined;
      if (env?.id != null && shared !== undefined && shared.length > 1) {
        if (placedWorkspace.has(env.id)) continue;
        placedWorkspace.add(env.id);
        entries.push({
          kind: "workspace",
          key: env.id,
          label: env.branchName ?? env.name ?? "Workspace",
          nodes: sortByOrder(shared, state.order[workspaceContainer(env.id)], (n) => n.thread.id, newestFirst),
        });
        continue;
      }
      entries.push(node);
    }
    const entryId = (entry: ProjectEntry) =>
      "kind" in entry ? workspaceContainer(entry.key) : entry.thread.id;
    const entryCreated = (entry: ProjectEntry) =>
      "kind" in entry
        ? Math.max(...entry.nodes.map((n) => n.thread.createdAt))
        : entry.thread.createdAt;
    projects.push({
      project,
      pinned,
      entries: sortByOrder(entries, state.order[projectContainer(project.id)], entryId, (a, b) => entryCreated(b) - entryCreated(a)),
      threadCount: nodes.length,
    });
  }
  projects.sort((a, b) => {
    const la = sinksToBottom(a.project);
    const lb = sinksToBottom(b.project);
    if (la !== lb) return la ? 1 : -1;
    const ra = pinnedRank.get(a.project.id);
    const rb = pinnedRank.get(b.project.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });

  const hiddenBySnooze = new Set<string>();
  for (const id of hiddenRoots) {
    hiddenBySnooze.add(id);
    for (const child of descendantsOf(id, childrenByParent)) hiddenBySnooze.add(child.id);
  }
  const attention = visible
    .filter((t) => !hiddenBySnooze.has(t.id) && needsAttention(t))
    .sort((a, b) => b.latestAttentionAt - a.latestAttentionAt);

  return { incidentThreads, privateCount, pinnedThreads, projects, snoozed, attention, toWake };
}

/** Ids in the order they render; used to keep drag targets inside one container. */
export function containerIds(entries: readonly ProjectEntry[]): string[] {
  return entries.map((entry) =>
    "kind" in entry ? workspaceContainer(entry.key) : entry.thread.id,
  );
}

export function isDescendant(
  candidateId: string,
  ancestorId: string,
  threads: ReadonlyMap<string, PluginSidebarThread>,
): boolean {
  let current = threads.get(candidateId);
  const seen = new Set<string>();
  while (current?.parentThreadId != null && !seen.has(current.id)) {
    if (current.parentThreadId === ancestorId) return true;
    seen.add(current.id);
    current = threads.get(current.parentThreadId);
  }
  return false;
}
