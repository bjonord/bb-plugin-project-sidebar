// Review-request automation for the Project Sidebar plugin.
//
// Each run: refreshes `bb review-queue` (PRs from your team, requested from you
// directly, and dependency bumps), spawns one review thread per new PR
// (at most REVIEW_MAX_NEW a run), batches new dependency bumps into one
// thread, asks an existing review thread to re-review when the PR gets new
// commits, then pushes the queue to the sidebar's "Review requests" section.
//
// Runs as a bb script automation in automation storage, where it keeps
// review-requests-state.json. `--dry-run` prints what it would do.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BB = process.env.BB_CLI || "bb";
const PROJECT = process.env.REVIEW_PROJECT || "proj_c32cx3wz8t";
const ENVIRONMENT = process.env.REVIEW_ENVIRONMENT || "/Users/bjorn.nordstrand/projects/tt";
const PROVIDER = process.env.REVIEW_PROVIDER || "claude-code";
const MODEL = process.env.REVIEW_MODEL || "claude-sonnet-5-5";
const REASONING = process.env.REVIEW_REASONING || "high";
const MAX_NEW = Number(process.env.REVIEW_MAX_NEW || 5);
const STATE_FILE = join(process.cwd(), "review-requests-state.json");
const DRY = process.argv.includes("--dry-run");

const DEP_AUTHORS = new Set(["vulnset-tt", "dependabot", "dependabot[bot]", "renovate", "renovate[bot]"]);
const isDeps = (pr) =>
  DEP_AUTHORS.has(pr.author) || /^(fix|chore|build)\(deps/i.test(pr.title) || /^bump /i.test(pr.title);
// Only PRs that ask for me by name (incl. re-requests) and dependency bumps. Team
// requests are left to the review dashboard, even from teammates or Pippi.
const wanted = (pr) => isDeps(pr) || pr.requestedVia === "you";
const keyOf = (pr) => `${pr.repo}#${pr.number}`;
const short = (pr) => `${pr.repo.split("/").at(-1)}#${pr.number}`;

function bb(args, input) {
  return execFileSync(BB, args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
}

function loadState() {
  if (!existsSync(STATE_FILE)) return { prs: {}, deps: {} };
  try {
    const state = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    return { prs: state.prs ?? {}, deps: state.deps ?? {} };
  } catch {
    return { prs: {}, deps: {} };
  }
}

function spawn(title, prompt) {
  if (DRY) {
    console.log(`[dry-run] would spawn "${title}"`);
    return null;
  }
  const out = bb(
    [
      "thread", "spawn",
      "--project", PROJECT,
      "--environment", ENVIRONMENT,
      "--provider", PROVIDER,
      "--model", MODEL,
      "--reasoning-level", REASONING,
      "--title", title.slice(0, 120),
      "--prompt-file", "-",
      "--json",
    ],
    prompt,
  );
  const thread = JSON.parse(out);
  if (thread.ok === false) throw new Error(thread.error?.message ?? out);
  console.log(`spawned ${thread.id} "${title}"`);
  return thread.id;
}

function tell(threadId, message) {
  if (DRY) {
    console.log(`[dry-run] would tell ${threadId}`);
    return true;
  }
  try {
    bb(["thread", "tell", threadId, "--message-file", "-"], message);
    console.log(`told ${threadId} to re-review`);
    return true;
  } catch (error) {
    console.log(`could not tell ${threadId}: ${error.message}`);
    return false;
  }
}

const SHARED_RULES = `Rules:
- Read-only. Use \`gh pr view\`, \`gh pr diff\` and \`gh pr checks\`. If a checkout of the repo exists under ~/projects/tt, you may read it, but never switch its branch or change files. If gh fails with a TLS or certificate error, rerun it with the sandbox disabled.
- Do not post anything to GitHub (review, comment, approval, label) until Björn tells you to in this thread. That go-ahead covers only the action he names.
- Never use the em-dash character in anything you write. Use a period, comma, colon or parentheses instead.`;

function verdictCommand(key, verdict) {
  return `echo '{"key":"${key}","verdict":"${verdict}"}' > "$TMPDIR/verdict.json" && bb plugin rpc call project-sidebar reviews_set_verdict --input-file "$TMPDIR/verdict.json"`;
}

function prPrompt(pr) {
  const key = keyOf(pr);
  return `Review this pull request for Björn: ${pr.url}
${short(pr)} "${pr.title}" by @${pr.author}, +${pr.additions}/-${pr.deletions} in ${pr.changedFiles} files, checks: ${pr.checks ?? "unknown"}.${pr.newCommitsSinceMyReview ? " Björn reviewed it before; focus on the commits since his last review." : ""}

${SHARED_RULES}
- When Björn says "approve", submit an approving review with your drafted comments. When he says "post", submit the drafted comments as a comment review. When he says "reply", answer his question in the thread only.

Reply in this shape:
1. **Verdict**: Approve, Approve with comments, Request changes, or Needs discussion, then two sentences on why.
2. **What it does**: two or three bullets.
3. **Findings**: each with severity (blocker, should-fix, nit), file:line, the problem, and a drafted review comment in Björn's voice (short, plain, friendly). Say "None" if there are none.
4. **Risk**: what could break in production and how to check after deploy, if anything.

Last step: record the verdict in Björn's sidebar by running this, with VERDICT replaced by approve, comments, changes or discuss:
\`${verdictCommand(key, "VERDICT")}\``;
}

function depsPrompt(prs) {
  const list = prs
    .map((pr) => `- ${pr.url} "${pr.title}" by @${pr.author}, checks: ${pr.checks ?? "unknown"}, conflicts: ${pr.conflicts ? "yes" : "no"}`)
    .join("\n");
  return `Triage these dependency update pull requests waiting for Björn's review. Use the dependabot-review skill if it is available.

${list}

${SHARED_RULES}
- When Björn says "approve", approve only the PRs you marked safe (\`gh pr review --approve\`) and list exactly which ones you approved.

For each PR read \`gh pr view\` and \`gh pr diff\`, the advisory or changelog for the version jump, and the checks. Put each PR in one group: Safe to approve, Needs a look, or Do not merge.

Reply with each group as a bold line followed by bullets "<repo>#<n> <package> <from> to <to>. <why in one sentence>. <link>", then one line with your recommendation.

Last step: record each verdict in Björn's sidebar. For every PR run this, with KEY replaced by "<owner>/<repo>#<number>" (for example Teamtailor/deploytailor#303) and VERDICT by approve (safe), discuss (needs a look) or changes (do not merge):
\`${verdictCommand("KEY", "VERDICT")}\``;
}

const queue = JSON.parse(bb(["review-queue", "refresh", "--json"]));
if (queue.error) {
  console.error(`review-queue error: ${queue.error}`);
  process.exit(1);
}

const state = loadState();
const open = (queue.pullRequests ?? []).filter((pr) => !pr.isDraft && wanted(pr));
const openKeys = new Set(open.map(keyOf));
const prs = open
  .filter((pr) => !isDeps(pr))
  .sort((a, b) => Number(b.fromTeammate) - Number(a.fromTeammate) || a.requestedAt.localeCompare(b.requestedAt));
const deps = open.filter(isDeps);

let spawned = 0;
for (const pr of prs) {
  const key = keyOf(pr);
  const entry = state.prs[key];
  if (entry === undefined) {
    if (spawned >= MAX_NEW) continue;
    const threadId = spawn(`Review: ${short(pr)} ${pr.title}`, prPrompt(pr));
    spawned += 1;
    if (threadId !== null) state.prs[key] = { threadId, lastCommitAt: pr.lastCommitAt };
  } else if (pr.lastCommitAt > entry.lastCommitAt) {
    const told = tell(
      entry.threadId,
      `New commits were pushed to ${pr.url} (latest ${pr.lastCommitAt}). Re-review the commits since your last review, update the verdict and findings, and record the verdict in the sidebar again. Same rules as before: nothing is posted to GitHub until Björn says so.`,
    );
    if (told) entry.lastCommitAt = pr.lastCommitAt;
    else delete state.prs[key];
  }
}

const newDeps = deps.filter((pr) => state.deps[keyOf(pr)] === undefined);
if (newDeps.length > 0) {
  const threadId = spawn(`Review: ${newDeps.length} dependency bumps`, depsPrompt(newDeps));
  if (threadId !== null) for (const pr of newDeps) state.deps[keyOf(pr)] = threadId;
}

for (const key of Object.keys(state.prs)) if (!openKeys.has(key)) delete state.prs[key];
for (const key of Object.keys(state.deps)) if (!openKeys.has(key)) delete state.deps[key];

const items = open.map((pr) => {
  const key = keyOf(pr);
  return {
    key,
    repo: pr.repo,
    number: pr.number,
    title: pr.title.slice(0, 500),
    url: pr.url,
    author: pr.author,
    deps: isDeps(pr),
    threadId: (isDeps(pr) ? state.deps[key] : state.prs[key]?.threadId) ?? null,
    requestedAt: pr.requestedAt ?? null,
    updatedAt: pr.updatedAt ?? null,
    lastCommitAt: pr.lastCommitAt ?? null,
  };
});

if (DRY) {
  console.log(`[dry-run] ${prs.length} PRs, ${deps.length} dependency bumps, ${spawned} would be spawned`);
} else {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  const payloadFile = join(process.cwd(), "review-requests-payload.json");
  writeFileSync(payloadFile, JSON.stringify({ fetchedAt: queue.fetchedAt ?? new Date().toISOString(), items }));
  bb(["plugin", "rpc", "call", "project-sidebar", "reviews_set", "--input-file", payloadFile]);
  console.log(`queue: ${prs.length} PRs, ${deps.length} dependency bumps; spawned ${spawned}`);
}
