# bb-plugin-project-sidebar

A bb sidebar that groups threads by project and shared workspace, with snooze, an incident group and a recently archived list. Its optional "Review requests" section gives every PR that asks for your review its own agent review thread, with a verdict badge (approve, comments, changes, discuss).

## Install

```sh
bb plugin install git:https://github.com/bjonord/bb-plugin-project-sidebar.git
```

Grouping, snooze, incidents and the archived list work without anything else.

## Review requests (optional)

Needs:

- `gh`, logged in.
- The [review-queue](https://github.com/bjonord/bb-plugin-review-queue) plugin, with your team set: `bb review-queue teams set <org/team-slug>`.
- An hourly automation that runs `automation/review-requests.mjs` (below).

Each run picks up PRs that request you by name, plus dependency bumps. It starts up to 5 new review threads (one full agent run each, Sonnet at high reasoning), batches new dependency bumps into one thread, and asks an existing review thread to re-review when its PR gets new commits. Lower `REVIEW_MAX_NEW` to spend less.

Review threads are read-only. Nothing is posted to GitHub until you say "approve", "post" or "reply" in the thread.

### Set it up

1. Save the script somewhere you keep, and read it:
   ```sh
   mkdir -p ~/.bb-scripts && curl -fsSL https://raw.githubusercontent.com/bjonord/bb-plugin-project-sidebar/main/automation/review-requests.mjs -o ~/.bb-scripts/review-requests.mjs
   ```
2. Preview what it would do. Fill in your bb project id (`bb project list`), the absolute path of the folder review threads start in, and your first name:
   ```sh
   cd "$(mktemp -d)" && REVIEW_PROJECT=<proj_id> REVIEW_ENVIRONMENT=<absolute path> REVIEWER_NAME=<first name> node ~/.bb-scripts/review-requests.mjs --dry-run
   ```
3. Create the automation. The cron below is hourly 08 to 17 on weekdays; adjust it and the timezone to yours. Add `--host <name>` if bb asks for it.
   ```sh
   bb automation create --project <proj_id> \
     --name "Review requests (hourly, weekdays)" \
     --cron "0 8-17 * * 1-5" --timezone <your/timezone> \
     --script-file ~/.bb-scripts/review-requests.mjs --interpreter node \
     --working-directory automation-storage --timeout 600000 \
     --env-json '{"REVIEW_PROJECT":"<proj_id>","REVIEW_ENVIRONMENT":"<absolute path>","REVIEWER_NAME":"<first name>"}'
   ```

bb stores its own copy of the script. After pulling a newer version, run `bb automation update <automation id> --project <proj_id> --script-file ~/.bb-scripts/review-requests.mjs`.

### Env vars

| Name | Required | Default | What |
|---|---|---|---|
| `REVIEW_PROJECT` | yes | | bb project the review threads go in |
| `REVIEW_ENVIRONMENT` | yes | | Absolute path the review threads start in |
| `REVIEWER_NAME` | yes | | Your first name, used in the review prompts |
| `REVIEW_DEP_AUTHORS` | no | | Extra dependency-bump bot logins, comma-separated |
| `REVIEW_PROVIDER` | no | `claude-code` | bb provider for review threads |
| `REVIEW_MODEL` | no | `claude-sonnet-5-5` | Model for review threads |
| `REVIEW_REASONING` | no | `high` | Reasoning level |
| `REVIEW_MAX_NEW` | no | `5` | Most new review threads per run |

The dependency-bump triage uses a `dependabot-review` skill if one is installed; without it the agent reviews the bumps on its own.
