import console from 'node:console';
import process from 'node:process';
import { appendFile } from 'node:fs/promises';

const { GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY, GH_TOKEN, PROMOTION_TOKEN, PREVIEW } = process.env;
const api = 'https://api.github.com';
const repository = `/repos/${GITHUB_REPOSITORY}`;
const owner = GITHUB_REPOSITORY.split('/')[0];
const day = 24 * 60 * 60 * 1000;
const now = Date.now();
const draftMarker = '<!-- shelfbridge-release-promotion -->';
const commentMarker = '<!-- shelfbridge-release-promotion-summary -->';

async function request(path, { method = 'GET', token = GH_TOKEN, body, scope = repository } = {}) {
  const response = await globalThis.fetch(api + scope + path, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify(body),
    signal: globalThis.AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(`GitHub API request failed (${method} ${path}, HTTP ${response.status}).`);
  }
  return response;
}

async function* pages(path) {
  const separator = path.includes('?') ? '&' : '?';
  for (let page = 1; ; page++) {
    const response = await request(`${path}${separator}per_page=100&page=${page}`);
    yield await response.json();
    if (!response.headers.get('link')?.includes('rel="next"')) return;
  }
}

async function branchHeads() {
  return Promise.all(['main', 'develop'].map(async (branch) => {
    const response = await request(`/git/ref/heads/${branch}`);
    return (await response.json()).object.sha;
  }));
}

async function report(text) {
  console.log(text);
  if (GITHUB_STEP_SUMMARY) await appendFile(GITHUB_STEP_SUMMARY, `${text}\n`);
}

function isManagedDraft(pull, comment) {
  return pull.draft && (comment || pull.body?.includes(draftMarker));
}

async function findSummaryComment(pull) {
  for await (const comments of pages(`/issues/${pull.number}/comments`)) {
    const summary = comments.find((comment) =>
      comment.user?.id === pull.user.id && comment.body?.startsWith(commentMarker)
    );
    if (summary) return summary;
  }
}

async function prepareRelease() {
  const [main, develop] = await branchHeads();
  const unpublished = new Set();
  let aheadBy;
  // Compare immutable revisions so GitHub can paginate a consistent commit range.
  for await (const comparison of pages(`/compare/${main}...${develop}`)) {
    aheadBy ??= comparison.ahead_by;
    for (const commit of comparison.commits) unpublished.add(commit.sha);
  }

  if (unpublished.size !== aheadBy) throw new Error('GitHub returned an incomplete commit comparison.');
  if (unpublished.size === 0) return report('No commits on develop are waiting for main.');

  const mergedByNumber = new Map();
  for await (const pulls of pages('/pulls?state=closed&base=develop')) {
    for (const pull of pulls) {
      if (pull.merged_at) mergedByNumber.set(pull.number, pull);
    }
  }
  const merged = [...mergedByNumber.values()].sort((a, b) => b.merged_at.localeCompare(a.merged_at));
  const waiting = merged.filter((pull) => unpublished.has(pull.merge_commit_sha));
  if (waiting.length === 0) return report('No merged pull requests on develop are waiting for main.');

  const latestMerge = merged[0].merged_at;
  const oldestWaiting = waiting.at(-1).merged_at;
  const reasons = [];
  if (waiting.length >= 8) reasons.push('at least 8 merged PRs are waiting');
  if (now - Date.parse(oldestWaiting) >= 30 * day) reasons.push('the oldest waiting PR was merged at least 30 days ago');
  if (now - Date.parse(latestMerge) >= 14 * day) reasons.push('develop has gone at least 14 days without a PR merge');

  const summary = [
    '### PRs waiting for main',
    '',
    `**${waiting.length} waiting.** Oldest waiting PR merged ${oldestWaiting.slice(0, 10)}. Most recent merge into develop ${latestMerge.slice(0, 10)}.`,
    '',
    ...waiting.slice().reverse().map((pull) => `- #${pull.number} (merged ${pull.merged_at.slice(0, 10)})`),
  ].join('\n');
  const open = await (await request(`/pulls?state=open&base=main&head=${encodeURIComponent(`${owner}:develop`)}`)).json();
  const existing = open.find((pull) => pull.head.repo?.full_name.toLowerCase() === GITHUB_REPOSITORY.toLowerCase());
  const comment = existing?.draft && await findSummaryComment(existing);
  if (existing && !isManagedDraft(existing, comment)) return report(`Release PR #${existing.number} is already open.\n\n${summary}`);
  if (!existing && reasons.length === 0) return report(`No release threshold met.\n\n${summary}`);

  const body = [commentMarker, summary, '', 'Updated by the ShelfBridge release promotion workflow.'].join('\n');
  if (comment?.body === body) return report(`The draft release PR #${existing.number} is current.\n\n${summary}`);

  const decision = existing ? `Refresh the summary comment on draft #${existing.number}` : `Open a draft because ${reasons.join(' or ')}`;
  if (PREVIEW === 'true') return report(`Preview only. ${decision}.\n\n${summary}`);

  if (!PROMOTION_TOKEN) throw new Error('Set RELEASE_PROMOTION_TOKEN in the ShelfBridge release-promotion environment with pull-request write access.');
  const [currentMain, currentDevelop] = await branchHeads();
  if (currentMain !== main || currentDevelop !== develop) {
    throw new Error('The release branches moved during this run. Re-run to check the current branches.');
  }

  let pull;
  if (existing) {
    pull = await (await request(`/pulls/${existing.number}`)).json();
    if (pull.state !== 'open' || !isManagedDraft(pull, comment) || pull.base.ref !== 'main' || pull.head.ref !== 'develop') {
      return report(`Release PR #${existing.number} changed during this run.\n\n${summary}`);
    }

    const actor = await (await request('/user', { token: PROMOTION_TOKEN, scope: '' })).json();
    if (actor.id !== pull.user.id) {
      throw new Error('Use a RELEASE_PROMOTION_TOKEN from the account that opened the active draft.');
    }
  } else {
    const response = await request('/pulls', {
      method: 'POST',
      token: PROMOTION_TOKEN,
      body: {
        title: 'chore: release ShelfBridge from develop',
        head: 'develop',
        base: 'main',
        draft: true,
        body: [
          '## Summary',
          '',
          'Promote the accumulated ShelfBridge changes from develop into main.',
          '',
          `Opened because ${reasons.join(' or ')}.`,
          '',
          '## Changes',
          '',
          'See the workflow summary comment for the merged PRs included in this batch.',
          '',
          '## Test plan',
          '',
          '- Confirm the release version has been bumped through its own PR into develop.',
          '- Review the release diff and verify the required checks before approving the merge.',
          '',
          'Prepared by the ShelfBridge release promotion workflow.',
          draftMarker,
        ].join('\n'),
      },
    });
    pull = await response.json();
  }

  // Keep refreshes off the PR description so concurrent maintainer edits are safe.
  await request(comment ? `/issues/comments/${comment.id}` : `/issues/${pull.number}/comments`, {
    method: comment ? 'PATCH' : 'POST',
    token: PROMOTION_TOKEN,
    body: { body },
  });
  await report(`${existing ? 'Refreshed the summary on' : 'Opened'} draft release PR #${pull.number}.\n\n${summary}`);
}

await prepareRelease();
