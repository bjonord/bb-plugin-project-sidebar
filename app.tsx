import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { DragEvent, KeyboardEvent as ReactKeyboardEvent, MouseEvent, ReactNode } from "react";
import {
  definePluginApp,
  experimental_resolveThreadStatus as resolveThreadStatus,
  experimental_THREAD_ACTION_GROUPS as THREAD_ACTION_GROUPS,
  experimental_ThreadActionsContextMenu as ThreadActionsContextMenu,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_useSidebarThreads as useSidebarThreads,
  experimental_useThreadActions as useThreadActions,
  ThreadTitle,
  useBbNavigate,
  useSdk,
  useSidebarThreadDraft,
  useSidebarThreadRowStatus,
  useSidebarThreadShortcut,
  type PluginSidebarProject,
  type PluginSidebarThread,
  type PluginThreadActionTarget,
  type PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import {
  buildModel,
  childContainer,
  formatSnoozeUntil,
  isBusy,
  isDescendant,
  INCIDENT_CONTAINER,
  PINNED_CONTAINER,
  projectContainer,
  SNOOZE_CHOICES,
  snoozeUntil,
  workspaceContainer,
  type ProjectEntry,
  type ProjectGroup,
  type SnoozeChoice,
  type ThreadNode,
} from "@/lib/model";
import { useNow, useReviews, useSidebarState } from "@/lib/state";
import { QUICK_REPLIES, QUICK_REPLY_SCOPES, QuickReplyButtons, sendQuickReply } from "@/lib/quick-replies";
import type { ArchivedLimit, ReviewItem, ReviewsState, ReviewVerdict, rpcContract, SidebarState } from "./server";
import type { useRpc } from "@get-bb/plugin-sdk/app";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type Sdk = ReturnType<typeof useSdk>;

const THREAD_MIME = "application/x-project-sidebar-thread";
const PROJECT_MIME = "application/x-project-sidebar-project";

type DropZone = "before" | "after" | "nest";

type Ctx = {
  rpc: Rpc;
  sdk: Sdk;
  state: SidebarState;
  threadsById: ReadonlyMap<string, PluginSidebarThread>;
  activeThreadId: string | null;
  onNavigate: () => void;
  dropThread: (draggedId: string, target: DropTarget) => void;
};

type DropTarget =
  | { kind: "thread"; threadId: string; zone: DropZone; container: string; siblings: string[] }
  | { kind: "project"; projectId: string }
  | { kind: "incident" };

function snoozeThreads(rpc: Rpc, threads: readonly PluginSidebarThread[], choice: SnoozeChoice) {
  const until = snoozeUntil(choice);
  return rpc
    .call("snooze", {
      threads: threads.map((t) => ({ id: t.id, wasBusy: isBusy(t) })),
      until,
    })
    .then(
      () => toast(`Snoozed until ${formatSnoozeUntil(until)}`),
      (error: unknown) => toast.error(`Snooze failed: ${String(error)}`),
    );
}

function toActionTarget(thread: PluginSidebarThread): PluginThreadActionTarget {
  const env = thread.environment;
  return {
    id: thread.id,
    projectId: thread.projectId,
    parentThreadId: thread.parentThreadId,
    parentNotifications: thread.parentNotifications,
    archivedAt: thread.archivedAt,
    pinnedAt: thread.pinnedAt,
    sectionId: thread.sectionId,
    isUnread: thread.isUnread,
    status: thread.status,
    environment: env?.id != null ? { id: env.id, path: env.path } : null,
  };
}

/** Section and project headers: small caps labels, so they never read as thread rows. */
const HEADER_TEXT = "text-[12px] font-semibold uppercase tracking-wide text-muted-foreground";
const COUNT_PILL = "rounded-full bg-muted px-1.5 text-[11px] font-medium tabular-nums text-muted-foreground";

/** Thread rows: left edge of the status slot at depth 0, and the indent per level. */
const ROW_BASE_PX = 18;
const ROW_STEP_PX = 14;
const rowPadding = (depth: number) => ROW_BASE_PX + depth * ROW_STEP_PX;

/** Static class pairs so Tailwind keeps them; a project's tile colour comes from its name. */
const AVATAR_TONES = [
  "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  "bg-fuchsia-500/15 text-fuchsia-700 dark:text-fuchsia-300",
  "bg-teal-500/15 text-teal-700 dark:text-teal-300",
  "bg-orange-500/15 text-orange-800 dark:text-orange-300",
];

function ProjectAvatar(props: { name: string }) {
  let hash = 0;
  for (const ch of props.name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const letter = props.name.trim().charAt(0).toUpperCase() || "?";
  return (
    <span
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded-md text-[12px] font-semibold",
        AVATAR_TONES[hash % AVATAR_TONES.length],
      )}
      aria-hidden
    >
      {letter}
    </span>
  );
}

/** A thin vertical line down the left of a nested list, under its parent's chevron. */
function GuideLine(props: { left: number }) {
  return (
    <li role="presentation" aria-hidden className="pointer-events-none absolute bottom-1 top-0 w-px bg-border" style={{ left: props.left }} />
  );
}

function containsThread(entries: ProjectEntry[], id: string | null): boolean {
  if (id === null) return false;
  const walk = (nodes: ThreadNode[]): boolean => nodes.some((n) => n.thread.id === id || walk(n.children));
  return entries.some((entry) => ("kind" in entry ? walk(entry.nodes) : walk([entry])));
}

const PREFIX = /^(.{2,24}?)\s*(?::|\s[-–]\s)\s*(\S.*)$/;

/**
 * Threads in a row that share a lead-in ("AI week: ...", "BB - ...") show it once as a
 * label above the run, and each title drops it. Order is kept; only consecutive runs count.
 */
function sharedPrefixes(nodes: ThreadNode[]): Map<string, { label?: string; title: string }> {
  const out = new Map<string, { label?: string; title: string }>();
  const parsed = nodes.map((node) => {
    const match = PREFIX.exec(node.thread.displayTitle ?? "");
    return match ? { id: node.thread.id, key: match[1]!.trim().toLowerCase(), label: match[1]!.trim(), rest: match[2]! } : null;
  });
  let i = 0;
  while (i < parsed.length) {
    const first = parsed[i];
    let j = i + 1;
    while (first && j < parsed.length && parsed[j]?.key === first.key) j++;
    if (first && j - i >= 2) {
      for (let k = i; k < j; k++) out.set(parsed[k]!.id, { label: k === i ? first.label : undefined, title: parsed[k]!.rest });
    }
    i = j;
  }
  return out;
}

function relativeTime(at: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - at) / 60000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d`;
  return `${Math.round(days / 7)}w`;
}

function IconButton(props: {
  icon: string;
  label: string;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={props.label}
      title={props.label}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        props.onClick?.(event);
      }}
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground",
        props.className,
      )}
    >
      <Icon name={props.icon} className="size-3.5" />
    </button>
  );
}

function SnoozeMenu(props: { rpc: Rpc; thread: PluginSidebarThread; onOpenChange?: (open: boolean) => void }) {
  return (
    <DropdownMenu onOpenChange={props.onOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Snooze"
          title="Snooze"
          onClick={(event) => event.stopPropagation()}
          className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Icon name="Clock" className="size-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" mobileTitle="Snooze">
        {SNOOZE_CHOICES.map((choice) => (
          <DropdownMenuItem
            key={choice.id}
            onSelect={() => void snoozeThreads(props.rpc, [props.thread], choice.id)}
          >
            <span className="flex-1">{choice.label}</span>
            <span className="text-[13px] text-muted-foreground">
              {formatSnoozeUntil(snoozeUntil(choice.id))}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function dropZoneFor(event: DragEvent<HTMLElement>, allowNest: boolean): DropZone {
  const rect = event.currentTarget.getBoundingClientRect();
  const y = (event.clientY - rect.top) / rect.height;
  if (!allowNest) return y < 0.5 ? "before" : "after";
  if (y < 0.28) return "before";
  if (y > 0.72) return "after";
  return "nest";
}

const ThreadRow = memo(function ThreadRow(props: {
  ctx: Ctx;
  node: ThreadNode;
  depth: number;
  container: string;
  siblings: string[];
  now: number;
  /** Title without a lead-in shared with neighbouring rows, and that lead-in on the first of them. */
  shortTitle?: string;
  prefixLabel?: string;
}) {
  const { ctx, node, depth } = props;
  const { thread } = node;
  const navigate = useBbNavigate();
  const { hasUnsubmittedDraft } = useSidebarThreadDraft(thread.id);
  const rowStatus = useSidebarThreadRowStatus(thread.id);
  const shortcut = useSidebarThreadShortcut(thread.id);
  const target = useMemo(() => toActionTarget(thread), [thread]);
  const [archive] = useThreadActions(target, { keys: ["bb--core/archive"] });
  const [zone, setZone] = useState<DropZone | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const collapseKey = `t:${thread.id}`;
  const collapsed = ctx.state.collapsed[collapseKey] === true;
  const hiddenChildren = useMemo(() => {
    if (!collapsed) return [];
    const out: PluginSidebarThread[] = [];
    const walk = (nodes: ThreadNode[]) => {
      for (const child of nodes) {
        out.push(child.thread);
        walk(child.children);
      }
    };
    walk(node.children);
    return out;
  }, [collapsed, node.children]);
  const status = resolveThreadStatus({
    thread,
    hiddenThreads: hiddenChildren,
    hasUnsubmittedDraft,
    rowStatus,
  });
  const active = ctx.activeThreadId === thread.id;

  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate.toThread(thread.id, { split: event.metaKey });
    ctx.onNavigate();
  };

  return (
    <li>
      {props.prefixLabel ? (
        <div className="truncate pb-0.5 pt-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground/70" style={{ paddingLeft: rowPadding(depth) + 22 }}>
          {props.prefixLabel}
        </div>
      ) : null}
      <ThreadActionsContextMenu thread={target}>
        <a
          href={thread.href}
          title={thread.displayTitle}
          onClick={open}
          draggable
          onDragStart={(event) => {
            event.dataTransfer.setData(THREAD_MIME, thread.id);
            event.dataTransfer.effectAllowed = "move";
          }}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes(THREAD_MIME)) return;
            event.preventDefault();
            setZone(dropZoneFor(event, true));
          }}
          onDragLeave={() => setZone(null)}
          onDrop={(event) => {
            const draggedId = event.dataTransfer.getData(THREAD_MIME);
            const dropZone = dropZoneFor(event, true);
            setZone(null);
            if (draggedId === "" || draggedId === thread.id) return;
            event.preventDefault();
            ctx.dropThread(draggedId, {
              kind: "thread",
              threadId: thread.id,
              zone: dropZone,
              container: props.container,
              siblings: props.siblings,
            });
          }}
          data-sidebar-thread-shortcut-target=""
          data-sidebar-thread-id={thread.id}
          aria-current={active ? "page" : undefined}
          aria-label={thread.displayTitle}
          aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
          className={cn(
            "group/row relative flex h-7 items-center gap-1.5 rounded-md pr-1.5 text-[14px] text-foreground no-underline outline-none",
            "hover:bg-accent/60 focus-visible:ring-1 focus-visible:ring-ring",
            active && "bg-primary/10 font-medium text-primary hover:bg-primary/15",
            thread.isUnread && !active && "bg-emerald-500/10 hover:bg-emerald-500/15",
            zone === "nest" && "ring-1 ring-primary bg-primary/10",
          )}
          style={{ paddingLeft: rowPadding(depth) }}
        >
          {active ? null : thread.isUnread ? (
            <span className="pointer-events-none absolute inset-y-1 left-0 w-0.5 rounded-full bg-emerald-500" aria-hidden />
          ) : null}
          {zone === "before" ? <span className="pointer-events-none absolute inset-x-1 top-0 h-0.5 rounded bg-primary" /> : null}
          {zone === "after" ? <span className="pointer-events-none absolute inset-x-1 bottom-0 h-0.5 rounded bg-primary" /> : null}
          {/* One slot for status and the sub-thread chevron, so titles start further left.
              An idle parent shows its chevron; a busy one swaps the glyph for it on hover. */}
          {(() => {
            const hasChildren = node.children.length > 0;
            const idle = status.indicator === "none";
            const chevron = hasChildren ? (
              <IconButton
                icon="ChevronRight"
                label={collapsed ? "Expand sub-threads" : "Collapse sub-threads"}
                className={cn("size-4 transition-transform", !collapsed && "rotate-90", !idle && "hidden group-hover/row:flex")}
                onClick={() => void ctx.rpc.call("set_collapsed", { key: collapseKey, collapsed: !collapsed })}
              />
            ) : null;
            return (
              <>
                {chevron}
                {hasChildren && idle ? null : (
                  <span
                    className={cn("flex size-4 shrink-0 items-center justify-center", hasChildren && "group-hover/row:hidden")}
                    aria-label={status.label ?? undefined}
                  >
                    <ThreadStatusGlyph indicator={status.indicator} rowStatus={status.rowStatus} size="compact" />
                  </span>
                )}
              </>
            );
          })()}
          <span className={cn("min-w-0 flex-1 truncate", thread.isUnread && !active && "font-semibold text-foreground")}>
            {props.shortTitle !== undefined ? props.shortTitle : <ThreadTitle threadId={thread.id} />}
          </span>
          {collapsed && node.children.length > 0 ? (
            <span className={cn(COUNT_PILL, "shrink-0")} title={`${hiddenChildren.length} hidden sub-thread${hiddenChildren.length === 1 ? "" : "s"}`}>
              +{hiddenChildren.length}
            </span>
          ) : null}
          <span
            className={cn(
              "flex shrink-0 items-center gap-0.5",
              menuOpen ? "flex" : "hidden group-hover/row:flex group-focus-within/row:flex",
            )}
          >
            <SnoozeMenu rpc={ctx.rpc} thread={thread} onOpenChange={setMenuOpen} />
            {archive !== undefined ? (
              <IconButton icon="Archive" label="Archive" onClick={() => void archive.action.run()} />
            ) : null}
          </span>
          <span
            className={cn(
              "w-7 shrink-0 text-right text-[12px] tabular-nums text-muted-foreground/70",
              menuOpen ? "hidden" : "group-hover/row:hidden group-focus-within/row:hidden",
            )}
            title={shortcut === null ? `Last activity ${new Date(thread.latestAttentionAt).toLocaleString()}` : undefined}
          >
            {shortcut !== null ? (
              <kbd className="rounded border border-border px-1 font-sans">{shortcut.label}</kbd>
            ) : (
              relativeTime(thread.latestAttentionAt, props.now)
            )}
          </span>
        </a>
      </ThreadActionsContextMenu>
      {node.children.length > 0 && !collapsed ? (
        <ThreadList ctx={ctx} nodes={node.children} depth={depth + 1} container={childContainer(thread.id)} now={props.now} />
      ) : null}
    </li>
  );
});

function ThreadList(props: { ctx: Ctx; nodes: ThreadNode[]; depth: number; container: string; now: number }) {
  const siblings = props.nodes.map((n) => n.thread.id);
  const prefixes = useMemo(() => sharedPrefixes(props.nodes), [props.nodes]);
  return (
    <ul className="relative flex flex-col">
      {props.depth > 0 ? <GuideLine left={rowPadding(props.depth - 1) + 8} /> : null}
      {props.nodes.map((node) => (
        <ThreadRow
          key={node.thread.id}
          ctx={props.ctx}
          node={node}
          depth={props.depth}
          container={props.container}
          siblings={siblings}
          now={props.now}
          shortTitle={prefixes.get(node.thread.id)?.title}
          prefixLabel={prefixes.get(node.thread.id)?.label}
        />
      ))}
    </ul>
  );
}

function entryKey(entry: ProjectEntry): string {
  return "kind" in entry ? workspaceContainer(entry.key) : entry.thread.id;
}

function ProjectSection(props: { ctx: Ctx; group: ProjectGroup; now: number; pinnedOrder: string[] }) {
  const { ctx, group } = props;
  const { project } = group;
  const navigate = useBbNavigate();
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(project.name);
  const [dropActive, setDropActive] = useState(false);
  const collapseKey = `p:${project.id}`;
  const collapsed = ctx.state.collapsed[collapseKey] === true;
  const siblings = group.entries.map(entryKey);
  const holdsActive = useMemo(() => containsThread(group.entries, ctx.activeThreadId), [group.entries, ctx.activeThreadId]);

  const commitRename = () => {
    setRenaming(false);
    const name = draft.trim();
    if (name === "" || name === project.name) return;
    ctx.sdk.projects.update({ projectId: project.id, name }).catch((error: unknown) => {
      toast.error(`Rename failed: ${String(error)}`);
    });
  };

  const togglePin = () => {
    const next = group.pinned
      ? props.pinnedOrder.filter((id) => id !== project.id)
      : [...props.pinnedOrder, project.id];
    void ctx.rpc.call("set_pinned_projects", { projectIds: next });
  };

  return (
    <section className="mt-3" data-sidebar-project-id={project.id}>
      <div
        draggable={group.pinned && !renaming}
        onDragStart={(event) => {
          event.dataTransfer.setData(PROJECT_MIME, project.id);
          event.dataTransfer.effectAllowed = "move";
        }}
        onDragOver={(event) => {
          const types = event.dataTransfer.types;
          if (types.includes(THREAD_MIME) || (group.pinned && types.includes(PROJECT_MIME))) {
            event.preventDefault();
            setDropActive(true);
          }
        }}
        onDragLeave={() => setDropActive(false)}
        onDrop={(event) => {
          setDropActive(false);
          const threadId = event.dataTransfer.getData(THREAD_MIME);
          const projectId = event.dataTransfer.getData(PROJECT_MIME);
          event.preventDefault();
          if (threadId !== "") {
            ctx.dropThread(threadId, { kind: "project", projectId: project.id });
          } else if (projectId !== "" && projectId !== project.id && group.pinned) {
            const without = props.pinnedOrder.filter((id) => id !== projectId);
            const index = without.indexOf(project.id);
            without.splice(index, 0, projectId);
            void ctx.rpc.call("set_pinned_projects", { projectIds: without });
          }
        }}
        className={cn(
          "group/project flex h-8 items-center gap-1.5 rounded-md px-1 text-[14px] font-semibold text-foreground",
          "hover:bg-accent/40",
          dropActive && "bg-primary/10 ring-1 ring-primary",
        )}
      >
        <IconButton
          icon="ChevronRight"
          label={collapsed ? `Expand ${project.name}` : `Collapse ${project.name}`}
          className={cn("size-4 transition-transform", !collapsed && "rotate-90")}
          onClick={() => void ctx.rpc.call("set_collapsed", { key: collapseKey, collapsed: !collapsed })}
        />
        <ProjectAvatar name={project.name} />
        {renaming ? (
          <input
            autoFocus
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commitRename}
            onKeyDown={(event: ReactKeyboardEvent<HTMLInputElement>) => {
              if (event.key === "Enter") commitRename();
              if (event.key === "Escape") {
                setDraft(project.name);
                setRenaming(false);
              }
            }}
            className="h-5 min-w-0 flex-1 rounded border border-border bg-background px-1 text-[13px] normal-case tracking-normal text-foreground outline-none"
          />
        ) : (
          <button
            type="button"
            className={cn("min-w-0 flex-1 truncate text-left", holdsActive && "text-primary")}
            onClick={() => void ctx.rpc.call("set_collapsed", { key: collapseKey, collapsed: !collapsed })}
            onDoubleClick={() => {
              if (project.isPersonal) return;
              setDraft(project.name);
              setRenaming(true);
            }}
            title={project.isPersonal ? project.name : "Double-click to rename"}
          >
            {project.name}
          </button>
        )}
        {group.pinned ? <Icon name="Star" className="size-3 shrink-0 text-muted-foreground/70 group-hover/project:hidden" /> : null}
        {collapsed && group.threadCount > 0 ? (
          <span className={cn(COUNT_PILL, "group-hover/project:hidden")}>{group.threadCount}</span>
        ) : null}
        <span className="hidden items-center gap-0.5 group-hover/project:flex">
          {!project.isPersonal ? (
            <IconButton
              icon="Edit"
              label={`Rename ${project.name}`}
              onClick={() => {
                setDraft(project.name);
                setRenaming(true);
              }}
            />
          ) : null}
          <IconButton icon="Star" label={group.pinned ? "Unpin project" : "Pin project"} onClick={togglePin} className={group.pinned ? "text-foreground" : undefined} />
          <IconButton
            icon="Plus"
            label={`New thread in ${project.name}`}
            onClick={() => {
              navigate.toCompose({ projectId: project.id, focusPrompt: true });
              ctx.onNavigate();
            }}
          />
        </span>
      </div>
      {collapsed ? null : group.entries.length === 0 ? (
        <p className="py-1 text-[13px] text-muted-foreground/70" style={{ paddingLeft: rowPadding(0) }}>No threads</p>
      ) : (
        <ul className="relative flex flex-col">
          <GuideLine left={12} />
          {group.entries.map((entry) =>
            "kind" in entry ? (
              <li key={entry.key}>
                <div className="flex h-7 items-center gap-1.5 text-[14px] text-muted-foreground" style={{ paddingLeft: rowPadding(0) }} title={entry.label}>
                  <span className="flex size-4 shrink-0 items-center justify-center">
                    <Icon name="GitBranch" className="size-3.5" />
                  </span>
                  <span className="truncate">{entry.label}</span>
                </div>
                <ThreadList ctx={ctx} nodes={entry.nodes} depth={1} container={workspaceContainer(entry.key)} now={props.now} />
              </li>
            ) : (
              <ThreadRow
                key={entry.thread.id}
                ctx={ctx}
                node={entry}
                depth={0}
                container={projectContainer(project.id)}
                siblings={siblings}
                now={props.now}
              />
            ),
          )}
        </ul>
      )}
    </section>
  );
}

function CollapsibleSection(props: {
  ctx: Ctx;
  stateKey: string;
  title: string;
  count?: number;
  defaultCollapsed?: boolean;
  trailing?: ReactNode;
  children: ReactNode;
}) {
  const stored = props.ctx.state.collapsed[props.stateKey];
  // Stored flag means "toggled from the default".
  const collapsed = (props.defaultCollapsed ?? false) !== (stored === true);
  return (
    <section className="mt-3 border-t border-border/60 pt-2">
      <div className={cn("flex h-7 items-center gap-1 px-1", HEADER_TEXT)}>
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1 text-left uppercase"
          onClick={() =>
            void props.ctx.rpc.call("set_collapsed", { key: props.stateKey, collapsed: stored !== true })
          }
        >
          <Icon name="ChevronRight" className={cn("size-3.5 transition-transform", !collapsed && "rotate-90")} />
          <span className="truncate">{props.title}</span>
          {props.count !== undefined ? <span className={COUNT_PILL}>{props.count}</span> : null}
        </button>
        {collapsed ? null : props.trailing}
      </div>
      {collapsed ? null : props.children}
    </section>
  );
}

function SnoozedList(props: { ctx: Ctx; items: { thread: PluginSidebarThread; snooze: { until: number } }[] }) {
  const navigate = useBbNavigate();
  return (
    <ul className="flex flex-col">
      {props.items.map(({ thread, snooze }) => (
        <li key={thread.id} className="group/row flex h-7 items-center gap-1.5 rounded-md pl-2 pr-1.5 text-[14px] text-muted-foreground hover:bg-accent/60">
          <Icon name="Clock" className="size-3.5 shrink-0" />
          <a
            href={thread.href}
            className="min-w-0 flex-1 truncate text-foreground/80 no-underline"
            onClick={(event) => {
              event.preventDefault();
              navigate.toThread(thread.id);
              props.ctx.onNavigate();
            }}
          >
            {thread.displayTitle}
          </a>
          <span className="shrink-0 text-[12px] group-hover/row:hidden">{formatSnoozeUntil(snooze.until)}</span>
          <button
            type="button"
            className="hidden shrink-0 rounded px-1.5 text-[12px] text-foreground hover:bg-accent group-hover/row:block"
            onClick={() => void props.ctx.rpc.call("wake", { threadIds: [thread.id] })}
          >
            Wake
          </button>
        </li>
      ))}
    </ul>
  );
}

const ARCHIVED_LIMITS: readonly ArchivedLimit[] = [5, 10, 25];

function RecentlyArchived(props: { ctx: Ctx; limit: ArchivedLimit }) {
  const { threads, experimental_archived: archived } = useSidebarThreads({
    experimental_lifecycles: ["archived"],
  });
  const recent = useMemo(
    () =>
      threads
        .filter((t) => t.isArchived && !t.isHidden)
        .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
        .slice(0, props.limit),
    [threads, props.limit],
  );
  useEffect(() => {
    if (archived?.status === "ready" && archived.hasNextPage && !archived.isFetchingNextPage && recent.length < props.limit) {
      void archived.fetchNextPage();
    }
  }, [archived, recent.length, props.limit]);

  if (archived?.status === "loading" && recent.length === 0) {
    return <p className="py-1 pl-7 text-[13px] text-muted-foreground">Loading…</p>;
  }
  if (recent.length === 0) return <p className="py-1 pl-7 text-[13px] text-muted-foreground/70">Nothing archived</p>;
  return (
    <ul className="flex flex-col">
      {recent.map((thread) => (
        <li key={thread.id} className="group/row flex h-7 items-center gap-1.5 rounded-md pl-2 pr-1.5 text-[14px] text-muted-foreground hover:bg-accent/60">
          <Icon name="Archive" className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{thread.displayTitle}</span>
          <button
            type="button"
            className="hidden shrink-0 items-center gap-1 rounded px-1.5 text-[12px] text-foreground hover:bg-accent group-hover/row:flex"
            onClick={() =>
              props.ctx.sdk.threads.unarchive({ threadId: thread.id }).then(
                () => toast(`Restored "${thread.displayTitle}"`),
                (error: unknown) => toast.error(`Restore failed: ${String(error)}`),
              )
            }
          >
            <Icon name="RotateCcw" className="size-3" />
            Restore
          </button>
        </li>
      ))}
    </ul>
  );
}

function IncidentSection(props: { ctx: Ctx; nodes: ThreadNode[]; now: number }) {
  const [dropActive, setDropActive] = useState(false);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    const start = (event: globalThis.DragEvent) => {
      if (event.dataTransfer?.types.includes(THREAD_MIME)) setDragging(true);
    };
    const end = () => setDragging(false);
    document.addEventListener("dragstart", start);
    document.addEventListener("dragend", end);
    document.addEventListener("drop", end);
    return () => {
      document.removeEventListener("dragstart", start);
      document.removeEventListener("dragend", end);
      document.removeEventListener("drop", end);
    };
  }, []);
  if (props.nodes.length === 0 && !dragging) return null;
  return (
    <section className="mb-2 rounded-md border border-red-500/40 bg-red-500/[0.06] pb-1">
      <div
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes(THREAD_MIME)) return;
          event.preventDefault();
          setDropActive(true);
        }}
        onDragLeave={() => setDropActive(false)}
        onDrop={(event) => {
          setDropActive(false);
          const threadId = event.dataTransfer.getData(THREAD_MIME);
          if (threadId === "") return;
          event.preventDefault();
          props.ctx.dropThread(threadId, { kind: "incident" });
        }}
        className={cn(
          "flex h-7 items-center gap-1.5 rounded-t-md px-2 text-[13px] font-semibold tracking-wide text-red-500",
          dropActive && "bg-red-500/15",
        )}
      >
        <Icon name="AlertTriangle" className="size-3.5" />
        <span className="flex-1">INCIDENT</span>
        {props.nodes.length > 0 ? <span className="font-normal">{props.nodes.length}</span> : null}
      </div>
      {props.nodes.length === 0 ? (
        <p className="px-2 pb-1 text-[13px] text-red-500/80">Drop a thread here</p>
      ) : (
        <ThreadList ctx={props.ctx} nodes={props.nodes} depth={0} container={INCIDENT_CONTAINER} now={props.now} />
      )}
    </section>
  );
}

const VERDICTS: Record<ReviewVerdict, { label: string; className: string }> = {
  approve: { label: "Approve", className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" },
  comments: { label: "Comments", className: "bg-sky-500/15 text-sky-700 dark:text-sky-300" },
  changes: { label: "Changes", className: "bg-red-500/15 text-red-600 dark:text-red-300" },
  discuss: { label: "Discuss", className: "bg-amber-500/15 text-amber-700 dark:text-amber-300" },
};

const REVIEW_DASHBOARD = "/plugins/review-queue/queue";

function dashboardPath(item: { repo: string; number: number } | null): string {
  if (item === null) return REVIEW_DASHBOARD;
  return `${REVIEW_DASHBOARD}/pr/${item.repo.split("/").map(encodeURIComponent).join("/")}/${item.number}`;
}

// The plugin SDK only navigates to a plugin's own panels, so open the review-queue
// plugin's dashboard by pushing its route the way bb's router does, then letting the
// router pick it up from a popstate event.
function openDashboard(path: string, onNavigate: () => void) {
  const previous = window.history.state as { idx?: number } | null;
  const idx = typeof previous?.idx === "number" ? previous.idx + 1 : 0;
  const state = { usr: null, key: Math.random().toString(36).slice(2, 10), idx };
  window.history.pushState(state, "", path);
  window.dispatchEvent(new PopStateEvent("popstate", { state }));
  onNavigate();
}

function ReviewRow(props: {
  ctx: Ctx;
  icon: string;
  title: string;
  subtitle: string;
  dashboard: string;
  threadId: string | null;
  verdict: ReviewVerdict | undefined;
  now: number;
  requestedAt: string | null;
  indent?: boolean;
  leading?: ReactNode;
  /** Last activity (ms) when the PR has been quiet for QUIET_MS or more. */
  quietSince?: number | null;
  /** Re-requested after my review with nothing pushed since; holds that review's state. */
  noNewCommits?: string | null;
  onDismiss?: () => void;
}) {
  const navigate = useBbNavigate();
  const thread = props.threadId === null ? undefined : props.ctx.threadsById.get(props.threadId);
  const isActive = thread !== undefined && thread.id === props.ctx.activeThreadId;
  const busy = thread !== undefined && isBusy(thread);
  const verdict = props.verdict === undefined ? null : VERDICTS[props.verdict];
  const open = () => {
    if (thread !== undefined) {
      navigate.toThread(thread.id);
      props.ctx.onNavigate();
    } else {
      openDashboard(props.dashboard, props.ctx.onNavigate);
    }
  };
  return (
    <li
      className={cn(
        "group/row relative flex h-7 cursor-pointer items-center gap-1.5 rounded-md pr-1.5 text-[14px] hover:bg-accent/60",
        props.indent ? "pl-7" : "pl-2",
        isActive && "bg-primary/15 ring-1 ring-primary/30",
      )}
      onClick={open}
      title={`${props.subtitle}: ${props.title}${thread === undefined ? " (no review thread yet, opens the review dashboard)" : ""}${props.quietSince != null ? ` (no activity for ${relativeTime(props.quietSince, props.now)})` : ""}`}
    >
      {isActive ? <span className="absolute inset-y-1 left-0 w-[3px] rounded-full bg-primary" /> : null}
      {props.leading}
      {busy ? (
        <span aria-label="Working" className="size-3 shrink-0 animate-spin rounded-full border border-muted-foreground/40 border-t-muted-foreground" />
      ) : (
        <Icon name={props.icon} className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      <span className={cn("min-w-0 flex-1 truncate", (props.quietSince != null || props.noNewCommits != null) && "text-muted-foreground")}>
        {props.title}
      </span>
      {props.noNewCommits == null ? null : (
        <span
          className="shrink-0 rounded-full bg-muted px-1.5 text-[11px] font-medium text-muted-foreground"
          title={`Re-requested, but nothing was pushed since your last review (${props.noNewCommits.toLowerCase().replace(/_/g, " ")})`}
        >
          no new commits
        </span>
      )}
      {verdict === null ? null : (
        <span className={cn("shrink-0 rounded px-1 text-[11px] font-medium", verdict.className)}>{verdict.label}</span>
      )}
      {props.quietSince != null ? (
        <span className="shrink-0 text-[12px] text-amber-600 group-hover/row:hidden dark:text-amber-400">
          {relativeTime(props.quietSince, props.now)} quiet
        </span>
      ) : props.requestedAt === null ? null : (
        <span className="shrink-0 text-[12px] text-muted-foreground group-hover/row:hidden">
          {relativeTime(Date.parse(props.requestedAt), props.now)}
        </span>
      )}
      {props.onDismiss === undefined ? null : (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            props.onDismiss?.();
          }}
          className="hidden shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground group-hover/row:block"
          title="Dismiss. It comes back if your review is re-requested or new commits are pushed."
        >
          <Icon name="X" className="size-3.5" />
        </button>
      )}
      <a
        href={props.dashboard}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          openDashboard(props.dashboard, props.ctx.onNavigate);
        }}
        className="hidden shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground group-hover/row:block"
        title="Open in the review dashboard"
      >
        <Icon name="ExternalLink" className="size-3.5" />
      </a>
    </li>
  );
}

const QUIET_MS = 14 * 24 * 60 * 60 * 1000;

function lastActivity(item: ReviewItem): number | null {
  const times = [item.updatedAt, item.lastCommitAt, item.requestedAt]
    .filter((time): time is string => time !== null)
    .map((time) => Date.parse(time))
    .filter((time) => Number.isFinite(time));
  return times.length === 0 ? null : Math.max(...times);
}

function ReviewSection(props: { ctx: Ctx; reviews: ReviewsState | null; now: number }) {
  const [depsOpen, setDepsOpen] = useState(false);
  if (props.reviews === null || props.reviews.items.length === 0) return null;
  const { items, verdicts, fetchedAt } = props.reviews;
  const quietSince = (item: ReviewItem): number | null => {
    const at = lastActivity(item);
    return at !== null && props.now - at >= QUIET_MS ? at : null;
  };
  const dismiss = (keys: string[]) => void props.ctx.rpc.call("reviews_dismiss", { keys });
  const prs = items.filter((item) => !item.deps);
  const quiet = prs.filter((item) => quietSince(item) !== null);
  const deps = items.filter((item) => item.deps);
  const depsThreadId = deps.map((item) => item.threadId).filter((id): id is string => id !== null).at(-1) ?? null;
  const collapseKey = "section:reviews";
  const collapsed = props.ctx.state.collapsed[collapseKey] === true;
  const label = (item: ReviewItem) => `${item.repo.split("/").at(-1)}#${item.number}`;
  return (
    <section className="mb-2">
      <button
        type="button"
        className={cn("flex h-7 w-full items-center gap-1 px-1 text-left", HEADER_TEXT)}
        onClick={() => void props.ctx.rpc.call("set_collapsed", { key: collapseKey, collapsed: !collapsed })}
        title={fetchedAt === null ? undefined : `Checked ${relativeTime(Date.parse(fetchedAt), props.now)} ago`}
      >
        <Icon name="ChevronRight" className={cn("size-3.5 transition-transform", !collapsed && "rotate-90")} />
        <Icon name="GitPullRequest" className="size-3.5" />
        <span className="flex-1">Review requests</span>
        <span className={COUNT_PILL}>{items.length}</span>
      </button>
      {collapsed ? null : (
        <ul className="flex flex-col">
          {prs.map((item) => (
            <ReviewRow
              key={item.key}
              ctx={props.ctx}
              icon="GitPullRequest"
              title={item.title}
              subtitle={`${label(item)} by ${item.author}`}
              dashboard={dashboardPath(item)}
              threadId={item.threadId}
              verdict={verdicts[item.key]}
              requestedAt={item.requestedAt}
              now={props.now}
              quietSince={quietSince(item)}
              noNewCommits={item.noNewCommits ? (item.myLastReview ?? "reviewed") : null}
              onDismiss={() => dismiss([item.key])}
            />
          ))}
          {quiet.length === 0 ? null : (
            <li>
              <button
                type="button"
                onClick={() => dismiss(quiet.map((item) => item.key))}
                className="flex h-7 w-full items-center gap-1.5 rounded-md pl-2 text-left text-[13px] text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                title="Hide every PR with no activity for 2 weeks or more. Each comes back if your review is re-requested or new commits are pushed."
              >
                <Icon name="BellOff" className="size-3.5" />
                Dismiss {quiet.length} quiet for 2+ weeks
              </button>
            </li>
          )}
          {deps.length === 0 ? null : (
            <ReviewRow
              ctx={props.ctx}
              icon="Package"
              title={`Dependency bumps (${deps.length})`}
              subtitle="Batched review"
              dashboard={dashboardPath(null)}
              threadId={depsThreadId}
              verdict={undefined}
              requestedAt={null}
              now={props.now}
              leading={
                <button
                  type="button"
                  className="-ml-1 shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent"
                  onClick={(event) => {
                    event.stopPropagation();
                    setDepsOpen(!depsOpen);
                  }}
                  title={depsOpen ? "Hide the bumps" : "List the bumps"}
                >
                  <Icon name="ChevronRight" className={cn("size-3 transition-transform", depsOpen && "rotate-90")} />
                </button>
              }
            />
          )}
          {depsOpen
            ? deps.map((item) => (
                <ReviewRow
                  key={item.key}
                  ctx={props.ctx}
                  icon="Package"
                  title={`${label(item)} ${item.title.replace(/^\w+\(deps\):\s*/i, "")}`}
                  subtitle={`${label(item)} by ${item.author}`}
                  dashboard={dashboardPath(item)}
                  threadId={null}
                  verdict={verdicts[item.key]}
                  requestedAt={item.requestedAt}
                  now={props.now}
                  quietSince={quietSince(item)}
                  onDismiss={() => dismiss([item.key])}
                  indent
                />
              ))
            : null}
        </ul>
      )}
    </section>
  );
}

function AttentionBar(props: { ctx: Ctx; attention: PluginSidebarThread[] }) {
  const navigate = useBbNavigate();
  const count = props.attention.length;
  if (count === 0) return null;
  const jump = () => {
    const ids = props.attention.map((t) => t.id);
    const current = props.ctx.activeThreadId === null ? -1 : ids.indexOf(props.ctx.activeThreadId);
    const next = props.attention[(current + 1) % count]!;
    navigate.toThread(next.id);
    props.ctx.onNavigate();
  };
  return (
    <button
      type="button"
      onClick={jump}
      className="mb-1 flex h-7 w-full items-center gap-1.5 rounded-md bg-amber-500/10 px-2 text-[13px] font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
      title="Jump to the next thread that needs attention"
    >
      <Icon name="BellDot" className="size-3.5" />
      <span className="flex-1 text-left">
        {count === 1 ? "1 thread needs attention" : `${count} threads need attention`}
      </span>
      <span className="text-[12px] opacity-80">Jump</span>
    </button>
  );
}

function ProjectSidebar(props: PluginThreadListProps) {
  const { status, threads, projects } = useSidebarThreads();
  const { rpc, state } = useSidebarState();
  const reviews = useReviews();
  const sdk = useSdk();
  const reviewThreadIds = useMemo(
    () => new Set((reviews?.items ?? []).map((item) => item.threadId).filter((id): id is string => id !== null)),
    [reviews],
  );
  const nextExpiry = useMemo(() => {
    if (state === null) return null;
    const untils = Object.values(state.snoozes).map((s) => s.until);
    return untils.length === 0 ? null : Math.min(...untils);
  }, [state]);
  const now = useNow(60_000, nextExpiry);

  const threadsById = useMemo(() => new Map(threads.map((t) => [t.id, t])), [threads]);
  const model = useMemo(
    () => (state === null ? null : buildModel({ threads, projects, state, now, reviewThreadIds })),
    [threads, projects, state, now, reviewThreadIds],
  );

  const wakeSent = useRef(new Set<string>());
  useEffect(() => {
    if (model === null) return;
    const fresh = model.toWake.filter((id) => !wakeSent.current.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) wakeSent.current.add(id);
    void rpc.call("wake", { threadIds: fresh }).finally(() => {
      for (const id of fresh) wakeSent.current.delete(id);
    });
  }, [model, rpc]);

  if (status === "loading" || state === null || model === null) {
    return <p className="p-3 text-[13px] text-muted-foreground">Loading threads…</p>;
  }
  if (status === "error") {
    return <p className="p-3 text-[13px] text-destructive">Could not load threads.</p>;
  }

  const dropThread = (draggedId: string, target: DropTarget) => {
    const dragged = threadsById.get(draggedId);
    if (dragged === undefined) return;
    const fail = (error: unknown) => toast.error(`Move failed: ${String(error)}`);
    const incidents = state.incidents;
    const inIncident = incidents.includes(draggedId);

    if (target.kind === "incident") {
      if (!inIncident) void rpc.call("set_incidents", { threadIds: [...incidents, draggedId] });
      return;
    }
    if (target.kind === "thread" && target.container === INCIDENT_CONTAINER && target.zone !== "nest") {
      const next = incidents.filter((id) => id !== draggedId);
      const index = next.indexOf(target.threadId);
      next.splice(target.zone === "before" ? index : index + 1, 0, draggedId);
      void rpc.call("set_incidents", { threadIds: next });
      return;
    }
    if (inIncident && !(target.kind === "thread" && target.zone === "nest" && target.container === INCIDENT_CONTAINER)) {
      void rpc.call("set_incidents", { threadIds: incidents.filter((id) => id !== draggedId) });
    }

    if (target.kind === "project") {
      if (dragged.projectId !== target.projectId) {
        toast("bb cannot move a thread to another project. Drop it onto a thread there to nest it.");
        return;
      }
      if (dragged.parentThreadId !== null) {
        sdk.threads.update({ threadId: draggedId, parentThreadId: null }).catch(fail);
      }
      return;
    }

    const targetThread = threadsById.get(target.threadId);
    if (targetThread === undefined) return;
    if (isDescendant(target.threadId, draggedId, threadsById)) {
      toast("A thread cannot be nested inside its own sub-thread.");
      return;
    }

    if (target.zone === "nest") {
      if (dragged.parentThreadId === target.threadId) return;
      sdk.threads.update({ threadId: draggedId, parentThreadId: target.threadId }).catch(fail);
      if (state.collapsed[`t:${target.threadId}`] === true) {
        void rpc.call("set_collapsed", { key: `t:${target.threadId}`, collapsed: false });
      }
      return;
    }

    const targetParent = targetThread.parentThreadId !== null && threadsById.has(targetThread.parentThreadId)
      ? targetThread.parentThreadId
      : null;
    const draggedParent = dragged.parentThreadId !== null && threadsById.has(dragged.parentThreadId)
      ? dragged.parentThreadId
      : null;
    if (targetParent === null && dragged.projectId !== targetThread.projectId) {
      toast("bb cannot move a thread to another project. Drop it onto a thread there to nest it.");
      return;
    }
    if (targetParent !== draggedParent) {
      sdk.threads.update({ threadId: draggedId, parentThreadId: targetParent }).catch(fail);
    }
    const siblings = target.siblings.filter((id) => id !== draggedId);
    const index = siblings.indexOf(target.threadId);
    siblings.splice(target.zone === "before" ? index : index + 1, 0, draggedId);
    void rpc.call("set_order", { container: target.container, threadIds: siblings });
  };

  const ctx: Ctx = {
    rpc,
    sdk,
    state,
    threadsById,
    activeThreadId: props.activeThreadId,
    onNavigate: props.onNavigate,
    dropThread,
  };

  const pinnedOrder = state.pinnedProjects.filter((id) => projects.some((p: PluginSidebarProject) => p.id === id));
  const isEmpty = model.incidentThreads.length === 0 && model.pinnedThreads.length === 0 && model.projects.length === 0;

  return (
    <div className="flex flex-col px-2 pb-4 pt-1" data-project-sidebar="">
      {model.privateCount > 0 || state.hidePrivate ? (
        <div className="mb-1 flex justify-end">
          <button
            type="button"
            onClick={() => void rpc.call("set_hide_private", { hidden: !state.hidePrivate })}
            title={state.hidePrivate ? "Show private threads" : "Hide private threads"}
            aria-pressed={state.hidePrivate}
            className={cn(
              "flex h-6 items-center gap-1 rounded-md px-2 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground",
              state.hidePrivate && "bg-accent/60 text-foreground",
            )}
          >
            <Icon name="EyeOff" className="size-3.5" />
            {state.hidePrivate ? `Private hidden (${model.privateCount})` : "Hide private"}
          </button>
        </div>
      ) : null}
      <AttentionBar ctx={ctx} attention={model.attention} />
      <IncidentSection ctx={ctx} nodes={model.incidentThreads} now={now} />
      <ReviewSection ctx={ctx} reviews={reviews} now={now} />
      {model.pinnedThreads.length > 0 ? (
        <section>
          <div className={cn("flex h-7 items-center gap-1 px-1", HEADER_TEXT)}>
            <Icon name="Star" className="size-3.5" />
            <span>Pinned</span>
          </div>
          <ThreadList ctx={ctx} nodes={model.pinnedThreads} depth={0} container={PINNED_CONTAINER} now={now} />
        </section>
      ) : null}
      {model.projects.map((group) => (
        <ProjectSection key={group.project.id} ctx={ctx} group={group} now={now} pinnedOrder={pinnedOrder} />
      ))}
      {isEmpty ? <p className="p-3 text-[13px] text-muted-foreground">No active threads.</p> : null}
      {model.snoozed.length > 0 ? (
        <CollapsibleSection ctx={ctx} stateKey="section:snoozed" title="Snoozed" count={model.snoozed.length} defaultCollapsed>
          <SnoozedList ctx={ctx} items={model.snoozed} />
        </CollapsibleSection>
      ) : null}
      <CollapsibleSection
        ctx={ctx}
        stateKey="section:archived"
        title="Recently archived"
        defaultCollapsed
        trailing={
          <span className="flex items-center gap-0.5">
            {ARCHIVED_LIMITS.map((limit) => (
              <button
                key={limit}
                type="button"
                onClick={() => void rpc.call("set_archived_limit", { limit })}
                className={cn(
                  "rounded px-1.5 text-[12px]",
                  state.archivedLimit === limit ? "bg-accent text-foreground" : "hover:bg-accent/60",
                )}
              >
                {limit}
              </button>
            ))}
          </span>
        }
      >
        <RecentlyArchived ctx={ctx} limit={state.archivedLimit} />
      </CollapsibleSection>
    </div>
  );
}

function useSnoozeActionData() {
  const { rpc, state } = useSidebarState();
  return { rpc, snoozes: state?.snoozes ?? {}, incidents: state?.incidents ?? [] };
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "quick-replies",
    scopes: QUICK_REPLY_SCOPES,
    actions: [{ id: "quick-replies", component: QuickReplyButtons }],
  });
  for (const reply of QUICK_REPLIES) {
    app.composer.experimental_registerCommand({
      id: `quick-reply-${reply.id}`,
      title: `Send "${reply.text}"`,
      defaultShortcut: { key: reply.key, mod: true, alt: true },
      run: ({ composer }) => sendQuickReply(composer, reply.text),
    });
  }

  app.slots.experimental_threadList({
    id: "project-sidebar",
    title: "Project Sidebar",
    description: "Threads grouped by project and shared workspace, with snooze and recently archived.",
    component: ProjectSidebar,
  });

  app.slots.experimental_threadAction({
    id: "incident",
    title: "INCIDENT group",
    icon: "AlertTriangle",
    group: THREAD_ACTION_GROUPS.organize,
    order: 5,
    useData: useSnoozeActionData,
    item: ({ thread, data }) => {
      const inIncident = data.incidents.includes(thread.id);
      return {
        label: inIncident ? "Remove from INCIDENT" : "Pin to INCIDENT",
        icon: "AlertTriangle",
        run: () =>
          data.rpc
            .call("set_incidents", {
              threadIds: inIncident
                ? data.incidents.filter((id) => id !== thread.id)
                : [...data.incidents, thread.id],
            })
            .then(() => undefined),
      };
    },
  });

  app.slots.experimental_threadAction({
    id: "snooze",
    title: "Snooze",
    icon: "Clock",
    group: THREAD_ACTION_GROUPS.state,
    order: 90,
    useData: useSnoozeActionData,
    item: ({ thread, data }) => {
      const snooze = data.snoozes[thread.id];
      if (snooze !== undefined && snooze.until > Date.now()) {
        return {
          label: "Wake",
          detail: `Snoozed until ${formatSnoozeUntil(snooze.until)}`,
          icon: "Clock",
          run: () => {
            void data.rpc.call("wake", { threadIds: [thread.id] });
          },
        };
      }
      return {
        label: "Snooze",
        icon: "Clock",
        choices: {
          items: SNOOZE_CHOICES.map((choice) => ({ id: choice.id, label: choice.label })),
        },
        run: ({ value }) => {
          const choice = SNOOZE_CHOICES.find((c) => c.id === value);
          if (choice === undefined) return;
          const until = snoozeUntil(choice.id);
          return data.rpc
            .call("snooze", { threads: [{ id: thread.id, wasBusy: isBusy(thread) }], until })
            .then(() => {
              toast(`Snoozed until ${formatSnoozeUntil(until)}`);
            });
        },
      };
    },
  });
});
