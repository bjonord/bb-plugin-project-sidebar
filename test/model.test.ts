import { buildModel, snoozeUntil } from "../lib/model";

const base = {
  title: null, titleFallback: null, lifecycleOwnerThreadId: null, parentNotifications: "auto",
  sourceThreadId: null, sectionId: null, originKind: null, originPluginId: null, providerId: "claude-code",
  status: "idle", runtimeStatus: "idle", queuedWork: "none", hasPendingInteraction: false,
  activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
  indicator: "none", indicatorLabel: null, isUnread: false, isPinned: false, pinnedAt: null,
  pinSortKey: null, isArchived: false, archivedAt: null, href: "", isHidden: false,
  environment: null, host: null, createdAt: 1, updatedAt: 1, lastReadAt: null, latestAttentionAt: 100,
};
const t = (id: string, o: object = {}): any => ({ ...base, id, displayTitle: id, projectId: "p1", parentThreadId: null, ...o });
const project = (id: string, name: string, isPersonal = false) => ({ id, name, isPersonal, href: "", settingsHref: "" });
const projects = [project("p1", "P1"), project("p2", "Empty"), project("p3", "PinnedEmpty")];
const st = (o: object = {}): any => ({ snoozes: {}, pinnedProjects: ["p3"], order: {}, collapsed: {}, archivedLimit: 10, incidents: [], ...o });
const now = 1000;
const snooze = (o: object = {}) => ({ a: { until: 5000, snoozedAt: 500, wasBusy: false, ...o } });
const names = (m: any) => m.projects.map((g: any) => `${g.project.name}:${g.entries.map((e: any) => e.thread?.id).join(",")}`).join(" | ");

let failures = 0;
const ok = (cond: boolean, msg: string) => {
  if (!cond) failures++;
  console.log(cond ? "PASS" : "FAIL", msg);
};

let m = buildModel({ threads: [t("a"), t("b", { parentThreadId: "a" }), t("c")], projects, state: st({ snoozes: snooze() }), now });
ok(names(m) === "PinnedEmpty: | P1:c", "snoozed parent hides child; empty project hidden; pinned empty project stays");
ok(m.snoozed.length === 1 && m.toWake.length === 0, "snoozed thread listed");

m = buildModel({ threads: [t("a", { status: "active" }), t("c")], projects, state: st({ snoozes: snooze() }), now });
ok(m.toWake.includes("a"), "agent starting work wakes");
m = buildModel({ threads: [t("a", { status: "active" }), t("c")], projects, state: st({ snoozes: snooze({ wasBusy: true }) }), now });
ok(m.toWake.length === 0, "busy at snooze time does not wake");
m = buildModel({ threads: [t("a", { latestAttentionAt: 600 })], projects, state: st({ snoozes: snooze({ wasBusy: true }) }), now });
ok(m.toWake.includes("a"), "agent update wakes");
m = buildModel({ threads: [t("a"), t("b", { parentThreadId: "a", hasPendingInteraction: true })], projects, state: st({ snoozes: snooze() }), now });
ok(m.toWake.includes("a"), "sub-thread needing input wakes parent");
m = buildModel({ threads: [t("a"), t("c")], projects, state: st({ snoozes: snooze({ until: 900 }) }), now });
ok(m.snoozed.length === 0 && names(m).includes("a"), "timer expiry wakes");

const d = new Date(2026, 10, 20, 23, 30);
const tomorrow = new Date(snoozeUntil("tomorrow", d));
const week = new Date(snoozeUntil("1w", d));
ok(tomorrow.getDate() === 21 && tomorrow.getHours() === 9, "tomorrow is next day 09:00");
ok(week.getDate() === 27 && week.getHours() === 9, "1 week is +7 days 09:00");
ok(snoozeUntil("1h", d) - d.getTime() === 3_600_000, "1 hour");

const env = { id: "e1", isWorktree: true, branchName: "feat" };
m = buildModel({ threads: [t("x", { environment: env }), t("y", { environment: env }), t("z")], projects, state: st(), now });
ok(m.projects[1]!.entries.some((e: any) => e.kind === "workspace" && e.nodes.length === 2), "shared worktree grouped");

m = buildModel({ threads: [t("q", { projectId: "me" }), t("c")], projects: [project("me", "Personal", true), ...projects], state: st({ pinnedProjects: ["me", "p3"] }), now });
ok(m.projects.at(-1)!.project.isPersonal, "personal project last even when pinned");
m = buildModel({ threads: [t("r", { projectId: "pv" }), t("c")], projects: [project("pv", "private"), ...projects], state: st({ pinnedProjects: ["pv", "p3"] }), now });
ok(m.projects.at(-1)!.project.name === "private", "project named private last");

m = buildModel({ threads: [t("a"), t("b", { parentThreadId: "a" }), t("c", { isPinned: true }), t("d")], projects, state: st({ incidents: ["b", "c", "gone"] }), now });
ok(m.incidentThreads.map((n) => n.thread.id).join(",") === "b,c", "INCIDENT keeps order and skips unknown ids");
ok(m.pinnedThreads.length === 0, "INCIDENT wins over bb pin");
const p1 = m.projects.find((g) => g.project.id === "p1")!;
const a = p1.entries.find((e: any) => e.thread?.id === "a") as any;
ok(a.children.length === 0, "INCIDENT sub-thread leaves its parent");

m = buildModel({ threads: [t("b"), t("c")], projects, state: st({ incidents: ["b"], snoozes: { b: { until: 5000, snoozedAt: 500, wasBusy: false } } }), now });
ok(m.incidentThreads.length === 0 && m.snoozed.length === 1, "snoozed INCIDENT thread hides from the group");

const priv = [project("pv", "private"), ...projects];
const privThreads = [t("r", { projectId: "pv", isPinned: true }), t("s", { projectId: "pv", hasPendingInteraction: true }), t("c")];
m = buildModel({ threads: privThreads, projects: priv, state: st({ hidePrivate: true, incidents: ["r"] }), now });
ok(!m.projects.some((g) => g.project.id === "pv") && m.incidentThreads.length === 0 && m.attention.length === 0, "hidden private: gone from groups, INCIDENT and attention");
ok(m.privateCount === 2, "hidden private still counted");
m = buildModel({ threads: privThreads, projects: priv, state: st({ hidePrivate: false }), now });
ok(m.projects.some((g) => g.project.id === "pv") && m.pinnedThreads.length === 1, "shown private: back in place");

const lateNight = new Date(snoozeUntil("tomorrow", new Date(2026, 11, 8, 0, 30)));
ok(lateNight.getDate() === 8 && lateNight.getHours() === 9, "00:30 tomorrow wakes same day 09:00");
const nearFive = new Date(snoozeUntil("tomorrow", new Date(2026, 11, 8, 4, 59)));
ok(nearFive.getDate() === 8 && nearFive.getHours() === 9, "04:59 tomorrow wakes same day 09:00");
const atFive = new Date(snoozeUntil("tomorrow", new Date(2026, 11, 8, 5, 0)));
ok(atFive.getDate() === 9 && atFive.getHours() === 9, "05:00 tomorrow wakes next day 09:00");
const weekLate = new Date(snoozeUntil("1w", new Date(2026, 11, 8, 0, 30)));
ok(weekLate.getDate() === 15, "1 week unchanged at night");

const mon = (d: Date) => new Date(snoozeUntil("monday", d));
let r = mon(new Date(2026, 11, 8, 14, 0));
ok(r.getDay() === 1 && r.getDate() === 14 && r.getHours() === 9, "Tuesday afternoon -> next Monday 09:00");
r = mon(new Date(2026, 11, 13, 23, 0));
ok(r.getDate() === 14 && r.getHours() === 9, "Sunday night -> Monday 09:00 next day");
r = mon(new Date(2026, 11, 14, 8, 0));
ok(r.getDate() === 14 && r.getHours() === 9, "Monday 08:00 -> same Monday 09:00");
r = mon(new Date(2026, 11, 14, 9, 0));
ok(r.getDate() === 21, "Monday 09:00 -> following Monday");
r = mon(new Date(2026, 11, 26, 10, 0));
ok(r.getMonth() === 11 && r.getDate() === 28, "Saturday -> Monday across month days");

if (failures > 0) process.exit(1);
