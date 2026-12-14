<!-- shared: content — keep in sync across Migz93 self-hosted apps; only Project Facts values differ -->

# Agent Guidelines

Read applicable ancestor/workspace instructions and this file before doing
any work in this repo.

Everything here is **always relevant** — environment, conventions, and the gates
you have to stop at. Material that only matters at a particular moment (opening
a PR, cutting a release, triaging a security finding) lives in `docs/` instead, and
the table below says when to go and read it.

> If a `LOCAL.md` file exists in this directory, read it — it contains
> environment-specific setup details for this machine. If it doesn't exist,
> ignore this note.

## Project Facts

The guidance in this file is shared across Hubarr, Pacearr and Shelfbridge.
Use the values in this table wherever a rule refers to the app name, port,
data directory, workspace or version files.

| | |
|---|---|
| App name | `shelfbridge` |
| Port | `9303` |
| Host data directory | `/opt/shelfbridge` |
| Container data directory | `/config` |
| Workspace path | `/workspaces/shelfbridge` |
| Version files | `package.json` and `package-lock.json` |
| Checks to run before closing out work | `npm run check` |
| Test suite | Server tests — `npm test` (also run in CI). Playwright end-to-end suite — `npm run test:e2e` against a configured disposable test instance (see [TESTING.md](TESTING.md#manual-smoke-test)). |
| Integrations to flag in review | Audiobookshelf, Hardcover, Grimmory, Chaptarr |

## Before You Start — What To Read

If the task you're about to do appears here, open the matching file **first**.
Don't guess at these — they contain conventions you will otherwise get wrong.

| If you're about to… | Read |
|---|---|
| Open a PR, or write PR/issue text | [docs/workflow.md](docs/workflow.md) |
| Cut a release or bump a version | [docs/workflow.md](docs/workflow.md) |
| Act on a security finding (code scanning or Dependabot) | [docs/workflow.md](docs/workflow.md) |
| Add logging or comments to new code | [docs/workflow.md](docs/workflow.md) |
| Add or change tests | [TESTING.md](TESTING.md) |
| Change the database schema | [docs/architecture.md](docs/architecture.md) |
| Pick a colour for any UI element | [docs/colour-scheme.md](docs/colour-scheme.md) |
| Change Docker, ports, or bind mounts | [docs/deployment.md](docs/deployment.md) |
| Add background cleanup or retention | [docs/maintenance.md](docs/maintenance.md) |

[docs/README.md](docs/README.md) indexes everything else, including the docs that
are specific to this app.

**Where new information belongs**, when you learn something worth writing down:

| Kind of information | Where it goes |
|---|---|
| Always true, needed on every task | this file |
| True only while doing a particular kind of work | the matching `docs/*.md` |
| True only for one branch or issue | that issue or PR, not a file |

## Where You're Running

For implementation work, check the branch, dirty state and concurrent use,
then start the app's devcontainer using the commands in `LOCAL.md` when present.
Edit source, install dependencies, and run application checks and tests inside
the devcontainer as its development user. Run authenticated Git operations
and CodeRabbit from the host checkout. Arrange the independent review through
applicable workspace instructions.
Run Docker builds and container management on the intended Docker host.

Before deployment work, identify the deployment host from `LOCAL.md` or the
owner's instructions. If the host is unclear or its Docker daemon is
unreachable, stop the affected step and report it. Never create the live data
directory on another host or count type checking alone as container validation.
For browser tests, use a [URL reachable from the devcontainer](TESTING.md#reaching-the-app-from-a-devcontainer).

The development image definition is `.devcontainer/Dockerfile`. The devcontainer
mounts the checkout at the workspace path in Project Facts. Keep machine-specific
paths and launcher commands in the ignored `LOCAL.md`.

On a fresh checkout without a local launcher, use a Dev Container client on the
Docker host. If `.devcontainer/devcontainer.json` is absent, copy
`.devcontainer/devcontainer.json.example` to that path. Open the checkout in the
container. The example uses BuildKit to build the repository's Dockerfile and
installs dependencies and Chromium on creation.

To migrate an existing local config, compare it with the example. Replace the
old `image` entry with the example's `build` settings. Remove any fixed
`--name` argument so the Dev Container client can name each checkout's
container. Remove Docker socket mounts and any Docker-outside-of-Docker
feature, then adopt the disposable `node_modules` volume and setup command.
Set `remoteUser` to `node` and verify that its UID and GID allow it to write to
the checkout. Preserve unrelated local settings and point the volume at
`node_modules` under your workspace folder. Check for
concurrent use and follow the [devcontainer removal rules](#close-out-finished-or-cancelled-work)
before a rebuild that removes the existing container. Before removal,
record each retained non-disposable volume's exact Docker name, mount path,
and options in the private retained-volume record. Configure the replacement to mount
those same volumes explicitly, preserving their contents. If the launcher cannot express
those mounts, use a Dev Container client with the local config instead.
Verify the retained mounts after rebuilding.

## Live Container Conventions

- Use the app name for the image, container and Compose service.
- Use the default bridge for standalone containers and the port from Project
  Facts. Preserve existing Compose networking. For Docker builds, use the
  default build network.
- Bind the host data directory as a single mount at the container data directory.
  Keep the data directory flat apart from subdirectories created by the app.
- Inspect existing runtime settings before live replacement. Preserve the data
  mount, port mapping, network, restart policy and overrides. Keep Compose-managed
  deployments under Compose. See [live replacement](TESTING.md#live-replacement-and-verification).
- For disposable containers, follow [TESTING.md](TESTING.md) and use fresh
  storage with a unique name.

## Rebuilding The Container After Code Changes

For implementation changes to the running app or image, use the
[Manual Smoke Test](TESTING.md#manual-smoke-test) procedure. Build a uniquely
tagged candidate on the Docker host and verify it in a disposable container
with fresh storage. After the required checks and disposable startup and health
checks pass, the owner's default is to replace the running app with the
**exact tested image** and verify it. An instruction to stop at validation or skip deployment
takes precedence. Preserve live data and runtime settings.

Documentation-only and review-only tasks do not trigger this deployment flow.
The PR and review gates below still apply.

---

## Docker cleanup at task closeout

Apply this checklist after successful validation, failed checks and cancellation.
Follow the project's teardown timing, active-job checks and deployment gates.

1. Record exact container names and IDs, image tags and IDs, volume names and any isolated builder name in the private task record as resources are created. Keep host setup in the local runbook.
2. Before removal, confirm task ownership, inspect mounts and check references from running and stopped containers, builds and concurrent work. A name prefix alone does not establish ownership. Defer cleanup if ownership or use is unclear.
3. Stop and remove task-owned disposable containers, then remove unused task-owned disposable volumes and superseded candidate, test and generated devcontainer images. Remove images by exact recorded tag or ID without forcing removal. Preserve resources needed for pending work and keep live images, persistent data and explicitly retained volumes.
4. After live replacement and its recovery path are verified, retain the private
   recovery record and remove unused superseded task-owned image references.
   Use the recorded GHCR image reference or Git commit for rollback. Do not
   create rollback tags or keep local images or stopped containers solely
   for rollback. Existing retained resources still require owner release and
   concurrent-use checks before removal.
5. Run `docker buildx du --builder <name>` to check cache usage and reclaimable space for the selected builder. Reclaim isolated task cache only after confirming the builder is task-owned and idle. Manage shared cache separately under a builder-scoped maintenance policy with age or size limits and an active-build check. Keep host-wide pruning out of task closeout.
6. Verify removals and record retained or deferred resources and the reason in the private task handoff.

## GitHub Workflow

The gates below are mandatory and apply on every piece of work. The mechanical
detail — PR body format, `gh` commands, release steps, security findings —
lives in [docs/workflow.md](docs/workflow.md). Follow the
[pull request authorization rules](docs/workflow.md#pull-request-conventions)
for every PR, including version-only bumps and release PRs.

### Before Starting Any Work — Branch Check (Mandatory)

Before writing or editing any code, **always check the current branch** with
`git branch --show-current`. Then act on what you find:

| Current branch | Situation | Action |
|---|---|---|
| `develop` | On the integration branch | Create a new `type/description` branch from `develop` and switch to it |
| `main` | On the stable branch | Create a new `type/description` branch from `develop` (not main) and switch to it |
| `feat/*`, `fix/*`, `chore/*` etc. | Already on a work branch | Continue work here — no new branch needed |
| Something unexpected | Unfamiliar branch | Ask the user before proceeding |

Do this **before** making any edits, installs, or file changes. Never start work
and then create the branch after the fact.

---

### The Full Development Flow

This is the required workflow for all changes. Follow it every time, in order:

```
type/branch-name branch → PR into develop → develop → chore/bump-version → PR into develop → PR into main → tag → release
```

**Step by step:**

1. **Start a new branch** from `develop` for every piece of work — features, bug
   fixes, chores, CI changes, everything — unless the branch check above found
   you already on this work's branch. Never commit new work directly to
   `develop` or `main`.
   - Branch naming: `feat/short-description`, `fix/short-description`,
     `chore/short-description`, `ci/short-description`, `docs/short-description`
2. **Do the work** on that branch. Commit as many times as needed.
3. **Complete the review gate.** Pass the required checks and complete the
   independent review first. Once a full pass is clean, offer the
   optional CodeRabbit review as described in "The Review Gate" below.
4. **Request approval to open a draft PR** into `develop`, unless the owner
   already authorized it. Use a semantic title (`feat:`, `fix:`, `chore:`, etc.)
   because the title becomes the changelog entry. Follow the
   [pull request conventions](docs/workflow.md#pull-request-conventions) for
   the PR bot review and moving the draft to ready.
5. **Merge an ordinary work PR** into `develop` with a squash merge
   (`gh pr merge --squash --delete-branch`). Delete the branch after merging.
   Use a merge commit for ancestry-reconciliation PRs; do not delete their
   branch automatically.
6. **Repeat** steps 1–5 for each piece of work. `develop` accumulates all the
   merged PRs.
7. **When ready to release**, create a `chore/bump-version-X.Y.Z` branch from
   `develop`, bump the version files, and open a PR into `develop`. Squash-merge
   it when the owner has authorized the merge. A version-only bump skips the
   ordinary review gate. A bump with logic changes follows it.
8. **Open a draft PR** from `develop` into `main`, then take it through the
   narrow [Release PR Review](#release-pr-review). Mark it ready only once
   release-safety blockers are resolved or accepted and no further fixes are
   pending. When the owner has authorized the merge, use a merge commit
   (`gh pr merge --merge`). This preserves `develop` ancestry on `main` and avoids
   future release conflicts. This triggers the release-drafter to generate
   release notes from all the PR titles since the last release.
9. **Tag the resulting release merge commit on `main`** with `vX.Y.Z` and push
   the tag. This triggers the Docker build workflow.
10. **Publish the GitHub release** — review the auto-generated draft and publish
    it.

---

### The Review Gate (Mandatory)

Implement and validate the work on its task branch, commit the intended changes,
and complete the independent review before offering CodeRabbit. Follow
applicable workspace instructions to arrange the reviewer. If those instructions
authorize automated review, use it without requiring manual prompt relaying.
The repository defines the review sequence; local CLI orchestration, account
setup and session handling belong in workspace instructions or ignored local
documentation.

Once a fresh full independent review is clean, offer CodeRabbit CLI or an
owner-approved skip. An explicit owner instruction to run or skip it already
supplies that choice. After a clean CLI result on the same revisions or an
explicit owner decision to skip or accept the result, ask to open the draft
PR unless it is already authorized. The owner triggers the separate CodeRabbit
PR bot review after the draft opens. Keep the PR in draft through any fixes.
Mark it ready only after its gates pass and the owner authorizes that step.
Follow the [pull request authorization rules](docs/workflow.md#pull-request-conventions)
before merging.

**This gate applies to:** ordinary work-branch PRs, including documentation.

**Version-only bump PRs in step 7 skip this gate:** run the required checks
before opening their draft PR with authorization. A bump that includes logic
changes follows the ordinary work-branch review gate.

The `develop` to `main` release PR follows the separate
[Release PR Review](#release-pr-review) after it is opened as a draft.

#### Ordering rules

- Offer CodeRabbit CLI only after a fresh full independent review is clean.
- Rerun affected checks after edits following either CodeRabbit review.
  Review focused fixes and dispositions in a delta, then get a fresh clean
  full review before clearing the new head or offering CodeRabbit again.
- Report each CodeRabbit CLI outcome and run count. After fixes clear the
  independent review, offer another CLI review or ask the owner to accept the
  disposition. Follow the existing limits and authorization rules.
- Failed, incomplete, rate-limited and stale reviews never count as clean.
  Follow workspace limits and obtain the owner's direction if clearance cannot
  be reached. Do not reset review counts to evade limits.

---

#### The Independent Review

The implementer and reviewer must be different people or agents. Use a fresh,
read-only reviewer session for each pass through the mechanism configured by
applicable workspace instructions or agreed with the owner. The organising
chat chooses the reviewer model for each run when model selection is available.
The reviewer assesses changes and never edits them or starts another review.

The organising chat may delegate investigation or implementation with clearly
bounded scope and separate file ownership where needed. It integrates the
results, runs the required checks and drives the review sequence. Keep the
reviewer separate from the agents that wrote the changes.

**The review loop** (the implementer drives this state machine — never wait for
the user to ask "what's next" or "can you do a full review"):

| Last review was... | Result | Next step |
|---|---|---|
| Full | Clean | The changeset is cleared for CodeRabbit CLI or the draft PR approval step if the owner already declined the CLI review |
| Full | Findings | Resolve each finding (see below), then request a **delta review** scoped to just the fix/disposition |
| Delta | Clean | Automatically request a new **full review** from scratch — a clean delta is never the finish line |
| Delta | Findings | Resolve each finding (see below), then request another **delta review** |

In words: the first review of a changeset is always a full review of the whole
diff. From there, keep alternating — a delta review after every round of fixes,
and once a delta review comes back clean, immediately trigger one more full
review from scratch, offered without being asked, before considering the
changeset done. Only a **full** review pass coming back clean clears it; a clean
delta review alone is never sufficient. Keep alternating full ⇄ delta-until-clean
until a full pass finds nothing new. This catches things a narrow delta view
misses (e.g. the same unsafe pattern repeated elsewhere in the codebase) while
keeping most rounds cheap.

**A review result is tied to the exact commit and base it reviewed, not to the
branch in general.** Always state the commit SHA being reviewed *and* the base
commit it was diffed against, in both the review request and the response. If
either moves before the PR is opened — a new commit is pushed, or the base
shifts because more work merged into `develop` — the prior result is void, even
if it was "Clean." Request a new review: a delta review if only expected fix
commits were added, a full review if the base itself changed underneath the
changeset.

**Review scope.** Start with the task goal and the diff. Findings should be
actionable problems the change introduces, exposes or makes worse. Read
surrounding code to verify impact and check callers and tests affected by the
change. A small nearby correction may be included when it directly supports
the task and is quick to verify. Briefly report material pre-existing issues
unrelated to the change for follow-up without blocking clearance. Leave
optional polish outside the review loop. Any edit included in the changeset
still needs the applicable checks and review for the new revision.

**Resolving a finding:** "findings" doesn't mean every suggestion must be
applied as-is. If the implementer agrees, fix it. If the implementer disagrees,
it should respond to the reviewer with its reasoning and evidence instead of
silently applying (or silently ignoring) the suggestion. The reviewer
re-evaluates against that reasoning. If they still disagree after that exchange,
surface it to the user for a decision — neither agent unilaterally overrides the
other. Whatever the outcome — a code change or a deliberate no-change — send it
through the next delta review like any other resolved finding, so the reviewer
confirms the final state before the next full pass.

**Review coordination:** the implementer tracks review state and proactively
drives the next delta or full pass using the workspace's review mechanism.
Manual relay is only needed when the chosen arrangement requires it; do not
make the owner copy prompts when local automation is available. Record exact
reviewed revisions and outcomes, keeping host-specific records private.

Push the task branch when authorized and needed for remote review. Open its
draft PR after the review gate and owner authorization.

---

#### The CodeRabbit CLI Review

Run from the host checkout with `--agent`, which produces structured output intended for an AI agent
rather than the interactive terminal UI:

```bash
coderabbit review --agent --committed --base origin/develop -c AGENTS.md docs/workflow.md
```

This CLI review is for committed work-branch changes against the intended
`develop` base. Fetch and verify that base first. Require a clean checkout and
ensure the explicit `-c` context files match the reviewed head, because they
are read from the working tree. Record the exact base and head. The separate
manual periodic review below is the only broad `develop`-against-`main` CLI review;
the `develop` → `main` release PR instead follows the narrow
[Release PR Review](#release-pr-review).

When reviewing coordinated changes across Hubarr, Pacearr and Shelfbridge,
run one CLI review at a time. Move to the next repo after the current review
has no applicable findings. If a fix is needed, apply it to every affected
repo and complete the independent delta and full review cycle before resuming
the CLI sequence. Review results apply only to their recorded revisions.

**Runs are slow and silent.** A review can take 10–15 minutes with no output —
it looks stuck, but it's working. Check in every 5 minutes; if nothing has
happened after 30 minutes, tell the user.

**Budget: aim for two CLI reviews per changeset or manually requested periodic
review.** This is not a hard cap. After the second review, the agent must stop
and ask before running another:

> You've used 2 CodeRabbit CLI reviews for this changeset or periodic review.
> Do you want me to run another, or proceed without one?

Never run a third without an explicit yes. Track the count and state it when
reporting results. The counter resets when a new changeset or periodic review
starts.

After edits prompted by a CodeRabbit review, rerun affected checks and obtain
a clean independent delta and fresh full review. A clean CLI result on the
same revisions or an owner-approved skip or acceptance clears the CLI gate.
Request draft PR approval if it is still needed.

---

### Periodic Develop-to-Main Review

This is a manual, broad review of the accumulated `develop` changes against
`main`. It is **not** scheduled, automated, a release gate, or a replacement
for the normal review gate above. Only start it when the project owner asks.

Fetch and verify the intended base, require a clean checkout, and ensure the
shared guidance used as context matches the reviewed head:

```bash
coderabbit review --agent --committed --base origin/main -c AGENTS.md
```

The two-review target in [The CodeRabbit CLI Review](#the-coderabbit-cli-review)
also applies to each periodic review.

Initially triage the findings and report recommendations to the project owner
before creating any GitHub issues. Identify important findings, group related
ones, suggest which should become normal issues, and distinguish minor or
optional findings from intentional, irrelevant, false-positive, or unsuitable
ones. Explain the reasoning for each disposition.

Do not create issues automatically. After the owner approves the proposed
follow-up work, create normal GitHub issues using the repository's existing
labels. Do not add review-specific labels. Intentional or unwanted findings may
be accepted without an issue; record that disposition in the triage report.

---

### Release PR Review

The CodeRabbit review on a normal `develop` → `main` release PR is a separate,
narrow release-safety check. Trigger it on the PR when necessary, and only act
on findings that could make the release unsafe: application failure, failed
startup or deployment, data loss or corruption, a broken database migration, a
serious security problem, or a serious failure in a core integration listed in
the `Integrations to flag in review` row of the Project Facts table.

Non-critical findings are not release blockers. After project-owner approval,
turn them into normal future-work issues or explicitly accept them; do not
automatically open additional release PRs for them.

If a release-safety blocker requires code changes, use the normal work-branch
flow: create a fix branch from `develop`, take its PR through the review gate,
and merge it into `develop`. The draft release PR then includes the fix; repeat
the release PR review before marking it ready. Do not commit the fix directly
to `develop`, `main`, or the release PR.

---

### Close Out Finished Or Cancelled Work

After the work PR merges or the owner cancels the work, check that the task
checkout is clean and available for cleanup. Switch back to the integration
branch and fast-forward it. Delete leftover branches
for this task on the server, GitHub and available clients once you have
verified the work was merged or the owner explicitly discarded it. Check
squash merges against the reviewed PR head. A PR closed without merging
requires confirmation that its work was discarded before deleting its branch.
Preserve unrelated branches and unsynchronized work. Report any cleanup that
needs to happen on a disconnected client.

When the PR closes or the owner cancels, check for concurrent use before
removing any task resource, including when a PR closes without merging.
Defer cleanup for resources another chat or process is using. Read the
private task record and follow [Docker cleanup at task closeout](#docker-cleanup-at-task-closeout) and
[disposable test cleanup](TESTING.md#disposable-test-cleanup) for leftovers.
Retain the separate `Live recovery` entry under the recovery policy. See
[live replacement and verification](TESTING.md#live-replacement-and-verification).

Identify the task's devcontainer through the local launcher, the Dev Container
client, or its `devcontainer.local_folder` label using the absolute checkout
path. Verify the workspace mount and inspect all mounts before removing the
container. Stop it before removal. Use the launcher or `docker rm -v` only
if every anonymous volume is confirmed disposable. Otherwise, before removal,
record each retained non-disposable anonymous volume's exact Docker name,
mount path, and options in the private retained-volume record.
Keep that section available for the next devcontainer setup. Remove the
container with `docker rm` without `-v`. Separately remove only the exact
dependency volume if it is confirmed task-owned, disposable, and unused.
Preserve the checkout and live deployment. Create the devcontainer again
when starting the next implementation task.

### Branch Rules Summary

| Branch | Purpose | Direct commits? |
|---|---|---|
| `main` | Stable, released code | Never |
| `develop` | Integration branch | Never — PRs only |
| `feat/*` | New features | Yes, this is where work happens |
| `fix/*` | Bug fixes | Yes |
| `chore/*` | Maintenance, version bumps, dependencies | Yes |
| `ci/*` | CI/workflow changes | Yes |
| `docs/*` | Documentation only | Yes |

---

### How The Agent Should Interpret The User's Instructions

The user will not always use precise git terminology. They may say things like:

- *"that's ready, push it"* — push the task branch, complete any outstanding
  checks and independent review, then follow the CodeRabbit/draft PR gate
- *"commit that to develop"* — this means open a PR into `develop`, not a direct
  commit
- *"let's get this into develop"* — same as above, open a PR
- *"merge develop into main"* or *"push to main"* — this is a release step, see
  the release flow in [docs/workflow.md](docs/workflow.md)

**When the user's instruction is ambiguous**, the agent should either:

- Interpret it charitably as the correct workflow step and proceed, explaining
  what it's doing ("your workflow says we open a PR to develop from this branch,
  so I'll do that now"), or
- Push back briefly if genuinely unclear ("just to check — did you want me to
  open a PR into develop, or push directly? Your workflow normally uses PRs.")

**Never silently commit directly to `develop` or `main`** when the user is
describing work on a feature or fix. That bypasses PRs and breaks the release
notes. If the user explicitly asks for a direct push, that's their call — do it
without re-litigating, but say what you're doing.

---

### Technical Docs Are Part Of The Work

- Treat technical documentation as part of the implementation for major or
  long-lived changes, not optional follow-up work
- If a change affects architecture, sync flow, persistence, external
  integrations, cleanup/deletion behaviour, or runtime behaviour in a lasting
  way, update the relevant file under `docs/` in the same branch/PR
- Start from `docs/README.md` when deciding where documentation belongs
- If no existing technical doc fits the change cleanly, add a new topic doc
  under `docs/` and link it from `docs/README.md`
- Keep `docs/` files to operational facts — tables, short steps, commands.
  Detailed rationale belongs in code comments next to the code, not in prose
- A doc whose first line carries a `shared: content` marker is kept identical
  across hubarr, pacearr and shelfbridge — change it in all of them, or not at all

---

### Tests

`TESTING.md` is the source of truth for what this repo's test setup is, how to
run it, and what each test covers. Read it rather than assuming — the three
projects do not have identical test infrastructure.

There are two layers, and they catch different things:

| Layer | Catches | Needs |
|---|---|---|
| **Server tests** | Failures that are invisible in the UI — the wrong rows deleted, a dry-run leaking a real write, a failed API call mistaken for "the library is empty", a migration corrupting data | Nothing running. A throwaway SQLite database that the test seeds itself, plus `fetch` or the source adapters swapped for fakes |
| **Playwright** | What the user sees — routes loading, filters applying, live refresh, auth redirects | A live, fully configured instance |

They are not redundant and neither substitutes for the other. Reach for a server
test when the failure would be **silent and destructive**; reach for Playwright
when the failure would be **visible**.

**When implementing a new feature**, before closing out the work consider
whether a test makes sense for it, at either layer. If it does, suggest it to
the user — describe what you'd test and which layer it belongs at, then ask if
they want it added. Don't add tests silently; always check first. When a test is
agreed and written, add a row for it in the relevant table in `TESTING.md`.

If the layer that fits is one this repo has not wired up yet, say so and point at
the issue tracking it. Do not force the test into the other layer to avoid the
gap — a UI test standing in for a logic test proves much less than it appears to.

---

### Agent Behaviour Expectations

Actively guide the workflow rather than waiting for perfect instructions:

- When the user starts new work: create a branch from `develop` automatically
- When implementation is complete, run required checks and independent review
  using workspace guidance. Offer CodeRabbit CLI after a clean full review.
- Drive the delta and full review loop, report the exact reviewed revisions and
  request draft PR approval after the CLI gate if still needed.
- When the user asks about releasing: confirm whether they mean prep, tag, or
  both
- When the user asks for a version bump: confirm patch/minor/major if not stated
- Track review state yourself — which pass was last, whether it was clean, how
  many CodeRabbit runs have been used
