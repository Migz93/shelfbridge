# ShelfBridge release promotion

The [Prepare release PR workflow](../.github/workflows/release-promotion.yml)
runs daily at 07:17 UTC or from **Actions → Prepare release PR → Run workflow**.
For a manual run, leave **Show the release decision without editing GitHub**
selected to preview the batch. Clear it to let the workflow create or update a
draft. Both modes apply the same rules.

The workflow starts a draft from `develop` into `main` when at least one merged
PR is waiting and any of these conditions is met:

- At least 8 merged PRs are waiting.
- The oldest waiting PR was merged at least 30 days ago.
- At least 14 days have passed since the latest PR merge into `develop`.

An existing open `develop` → `main` PR is the release PR for that batch. The
workflow keeps the generated list in a single comment on drafts it created.
Use the PR description for your release checklist and notes. Since the PR uses
`develop` as its source, later merges appear in the PR diff immediately. Use
that diff when reviewing the release. Closing a draft while a threshold is
still met allows the next active run to open a fresh one.

## After the draft opens

1. Confirm the release version with the owner and check whether the draft
   already includes that bump. If it still needs one, update `package.json` and
   `package-lock.json` together in a separate PR into `develop`. Merge that PR
   with the owner's approval. The release draft picks up the bump automatically.
2. Review the latest draft diff, resolve any
   [release-safety blockers](workflow.md#release-pr-review), and verify the
   required checks for the latest revision. Mark the PR ready after owner
   authorization. If marking it ready starts a review, address any applicable
   findings before merging.
3. With owner authorization, merge the release PR into `main` using a merge
   commit. Release Drafter then prepares the draft release notes. Follow the
   [existing release process](workflow.md#release-process) to tag the release
   merge commit on `main`. Confirm the tag-triggered Docker publish succeeds,
   then review the notes and publish the draft release.

## One-time setup

1. In [ShelfBridge's environment settings](https://github.com/Migz93/shelfbridge/settings/environments),
   create the `release-promotion` environment. Select **Selected branches and
   tags** and add a deployment rule allowing only the `develop` branch.
2. Create a fine-grained personal access token scoped to ShelfBridge with
   **Pull requests: write** permission. Save it as the `RELEASE_PROMOTION_TOKEN`
   secret in that environment.
3. Merge the workflow into `develop`, ShelfBridge's default branch. The preview job
   uses the read-only workflow token and has no promotion environment or
   promotion secret. Active runs use the environment secret to create drafts
   and refresh their summary comments.

If you rotate the token with a draft open, use a token from the account that
opened the draft.

For an early release, use the [manual release process](workflow.md#release-process)
and reuse any open promotion draft.
