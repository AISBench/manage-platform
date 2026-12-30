import { createHmac, timingSafeEqual } from 'node:crypto';
import { IntegrationError, requestJson, requiredString } from './http.js';

const API = 'https://api.github.com';
const PAGE_LIMIT = 1000; // Fail instead of publishing a silently truncated sync.
export function identityId(value) {
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return value;
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  return null;
}
const strings = (values, select) => [...new Set((Array.isArray(values) ? values : []).map(select).filter(value => typeof value === 'string' && value))];

// The primary repository keeps the historical `github:<number>` id so existing
// rows and links stay valid; other repositories namespace the owner and name.
export function itemIdForRepo(repo, number, primaryRepo) {
  if (!repo || !primaryRepo || String(repo).toLowerCase() === String(primaryRepo).toLowerCase()) return `github:${number}`;
  const [owner, name] = String(repo).split('/');
  return `github:${owner}:${name}:${number}`;
}
export function normalizeIssue(issue, pull, { repo, primaryRepo } = {}) {
  if (!issue || !Number.isSafeInteger(issue.number) || issue.number < 1 || !['open', 'closed'].includes(issue.state)) {
    throw new IntegrationError('GitHub returned invalid issue data');
  }
  const isPR = Boolean(issue.pull_request || pull);
  const item = {
    id: itemIdForRepo(repo, issue.number, primaryRepo),
    number: issue.number,
    kind: isPR ? 'pr' : 'issue',
    title: typeof issue.title === 'string' ? issue.title : '',
    body: typeof issue.body === 'string' ? issue.body : '',
    url: typeof issue.html_url === 'string' ? issue.html_url : '',
    state: issue.state,
    author: issue.user?.login || '',
    authorId: identityId(issue.user?.id),
    assignees: strings(issue.assignees, user => user?.login),
    assigneeIds: strings(issue.assignees, user => identityId(user?.id)),
    reviewers: strings(pull?.requested_reviewers ?? issue.requested_reviewers, user => user?.login),
    reviewerIds: strings(pull?.requested_reviewers ?? issue.requested_reviewers, user => identityId(user?.id)),
    labels: strings(issue.labels, label => typeof label === 'string' ? label : label?.name),
    updatedAt: issue.updated_at ?? null,
    createdAt: issue.created_at ?? null,
    ciStatus: null,
  };
  if (isPR) {
    item.draft = Boolean(pull?.draft ?? issue.draft);
    item.mergeableState = typeof pull?.mergeable_state === 'string' ? pull.mergeable_state : 'unknown';
    if (typeof pull?.head?.sha === 'string' && /^[a-fA-F0-9]{7,64}$/.test(pull.head.sha)) item.headSha = pull.head.sha;
    if (pull?.merged_at || issue.pull_request?.merged_at) item.merged = true;
  }
  return item;
}

export function verifyGitHubSignature(rawBody, signature, secret) {
  if (typeof secret !== 'string' || !secret || typeof signature !== 'string' || !/^sha256=[a-fA-F0-9]{64}$/.test(signature)) return false;
  if (typeof rawBody !== 'string' && !Buffer.isBuffer(rawBody) && !(rawBody instanceof Uint8Array)) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const actual = Buffer.from(signature.slice(7), 'hex');
  return timingSafeEqual(expected, actual);
}

function nextPage(headers, current, initial, count, pagination) {
  const link = headers?.get?.('link');
  if (link) {
    for (const entry of link.split(',')) {
      const match = entry.match(/^\s*<([^>]+)>\s*;(.*)$/);
      if (!match || !/\brel\s*=\s*(?:"[^"]*\bnext\b[^"]*"|next)(?:\s*;|\s*$)/i.test(match[2])) continue;
      let target;
      try { target = new URL(match[1], current); } catch { throw new IntegrationError('GitHub returned invalid pagination'); }
      // GitHub canonicalizes /repos/{owner}/{repo}/... to the numeric
      // /repositories/{id}/... alias in Link headers (including cursor links).
      // Allow only the identical resource suffix, and pin the first canonical
      // repository ID so later pages cannot switch to another repository.
      if (target.origin !== API || target.username || target.password || target.hash) {
        throw new IntegrationError('GitHub returned unsafe pagination');
      }
      if (target.pathname !== initial.pathname) {
        const original = initial.pathname.match(/^\/repos\/[^/]+\/[^/]+(\/.*)$/);
        const canonical = target.pathname.match(/^\/repositories\/([1-9]\d*)(\/.*)$/);
        if (!original || !canonical || canonical[2] !== original[1] || (pagination.canonicalPath && pagination.canonicalPath !== target.pathname)) {
          throw new IntegrationError('GitHub returned unsafe pagination');
        }
        pagination.canonicalPath = target.pathname;
      }
      for (const [key, value] of initial.searchParams) {
        if (key !== 'page' && target.searchParams.get(key) !== value) throw new IntegrationError('GitHub returned inconsistent pagination');
      }
      return target;
    }
    return null;
  }
  // GitHub supplies Link, but this fallback also supports compliant proxies
  // that omit it. One extra empty request is safe when exactly 100 results.
  if (count === 100) {
    const target = new URL(current);
    target.searchParams.set('page', String(Number(current.searchParams.get('page') || 1) + 1));
    return target;
  }
  return null;
}

async function paginate(url, request, select) {
  const initial = new URL(url);
  let current = initial;
  const visited = new Set();
  const pagination = { canonicalPath: null };
  const all = [];
  while (current) {
    if (visited.has(current.href) || visited.size >= PAGE_LIMIT) throw new IntegrationError('GitHub pagination limit or loop detected');
    visited.add(current.href);
    const { data, headers } = await request(current.href);
    const entries = select(data);
    if (!Array.isArray(entries)) throw new IntegrationError('GitHub returned invalid list data');
    all.push(...entries);
    current = nextPage(headers, current, initial, entries.length, pagination);
  }
  return all;
}

function checkState(run) {
  if (run?.status !== 'completed') return 'pending';
  if (['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale'].includes(run.conclusion)) return 'failure';
  if (['success', 'neutral', 'skipped'].includes(run.conclusion)) return 'success';
  return 'unknown';
}

async function ciStatus(base, sha, request) {
  if (typeof sha !== 'string' || !/^[a-fA-F0-9]{7,64}$/.test(sha)) throw new IntegrationError('GitHub returned invalid PR head');
  const states = [];
  for (const type of ['status', 'check-runs']) {
    try {
      const path = `${base}/commits/${sha}/${type}?per_page=100&page=1${type === 'check-runs' ? '&filter=latest' : ''}`;
      const entries = await paginate(path, request, data => type === 'status' ? data.statuses : data.check_runs);
      if (type === 'status') {
        // The combined status lists newest statuses first. Ignore superseded
        // statuses for the same context, including those on subsequent pages.
        const seen = new Set();
        for (const status of entries) {
          if (seen.has(status.context)) continue;
          seen.add(status.context);
          states.push(['failure', 'error'].includes(status.state) ? 'failure' : status.state === 'success' ? 'success' : status.state === 'pending' ? 'pending' : 'unknown');
        }
      } else {
        const latest = new Map();
        for (const run of entries) {
          const key = `${run.app?.id ?? ''}:${run.name}`;
          if (!latest.has(key) || (run.id ?? 0) > (latest.get(key).id ?? 0)) latest.set(key, run);
        }
        states.push(...[...latest.values()].map(checkState));
      }
    } catch (error) {
      if (error instanceof IntegrationError && error.status === 403 && !error.retryAt) states.push('unknown');
      else throw error;
    }
  }
  if (states.includes('failure')) return 'failure';
  if (states.includes('pending')) return 'pending';
  if (!states.length || states.includes('unknown')) return 'unknown';
  return 'success';
}

export async function fetchRepositoryItems({ repo, token, fetchImpl = fetch, timeoutMs = 10000, primaryRepo = repo }) {
  if (typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.split('/').some(part => part === '.' || part === '..')) {
    throw new IntegrationError('Invalid GitHub repository');
  }
  if (token !== undefined && token !== null && token !== '') requiredString(token, 'GitHub token');
  const base = `${API}/repos/${repo}`;
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aisbench-triage' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const request = url => requestJson(url, { fetchImpl, timeoutMs, headers, method: 'GET', label: 'GitHub' });
  const issues = await paginate(`${base}/issues?state=all&per_page=100&page=1`, request, data => data);
  const items = new Map();
  // Deliberately sequential: bounded API concurrency avoids a rate-limit burst
  // on larger repositories. Only open PRs need live review/check enrichment.
  for (const issue of issues) {
    // Validate the core issue before using its number in any request path.
    let item = normalizeIssue(issue, null, { repo, primaryRepo });
    let pull;
    if (issue.pull_request && issue.state === 'open') {
      ({ data: pull } = await request(`${base}/pulls/${issue.number}`));
      if (pull.number !== issue.number || !Array.isArray(pull.requested_reviewers) || !pull.head?.sha) {
        throw new IntegrationError('GitHub returned invalid pull request data');
      }
    }
    if (pull) {
      item = normalizeIssue(issue, pull, { repo, primaryRepo });
      item.ciStatus = await ciStatus(base, pull.head.sha, request);
    }
    // Concurrent changes during pagination can repeat an issue; keep one row.
    items.set(item.id, item);
  }
  return [...items.values()];
}

function repoBase(repo) {
  if (typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.split('/').some(part => part === '.' || part === '..')) {
    throw new IntegrationError('Invalid GitHub repository');
  }
  return `${API}/repos/${repo}`;
}
function issueNumber(number) {
  if (!Number.isSafeInteger(number) || number < 1) throw new IntegrationError('Invalid GitHub issue number');
  return number;
}
function refValue(ref) {
  if (typeof ref !== 'string' || !/^[a-fA-F0-9]{7,64}$/.test(ref)) throw new IntegrationError('GitHub returned invalid PR head');
  return ref;
}
function reader(repo, token, fetchImpl, timeoutMs = 15000) {
  const base = repoBase(repo);
  if (token !== undefined && token !== null && token !== '') requiredString(token, 'GitHub token');
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aisbench-triage' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return { base, request: url => requestJson(url, { fetchImpl, timeoutMs, headers, method: 'GET', label: 'GitHub' }) };
}

export async function fetchIssueComments({ repo, number, token, fetchImpl = fetch }) {
  const { base, request } = reader(repo, token, fetchImpl);
  return paginate(`${base}/issues/${issueNumber(number)}/comments?per_page=100&page=1`, request, data => data);
}
export async function fetchPullReviews({ repo, number, token, fetchImpl = fetch }) {
  const { base, request } = reader(repo, token, fetchImpl);
  return paginate(`${base}/pulls/${issueNumber(number)}/reviews?per_page=100&page=1`, request, data => data);
}
export async function fetchPullReviewComments({ repo, number, token, fetchImpl = fetch }) {
  const { base, request } = reader(repo, token, fetchImpl);
  return paginate(`${base}/pulls/${issueNumber(number)}/comments?per_page=100&page=1`, request, data => data);
}
// REST never exposes whether a review thread is resolved or its node id;
// GraphQL is the only source, so both are mapped onto the comment database ids.
async function reviewThreadGraphql({ token, query, variables, fetchImpl, errorMessage }) {
  const headers = {
    Accept: 'application/vnd.github+json', 'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aisbench-triage', Authorization: `Bearer ${token}`,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  let response;
  try {
    response = await fetchImpl('https://api.github.com/graphql', {
      method: 'POST', headers, body: JSON.stringify({ query, variables }),
      redirect: 'error', signal: controller.signal,
    });
  } catch {
    throw new IntegrationError(errorMessage);
  } finally {
    clearTimeout(timer);
  }
  if (!response?.ok) throw new IntegrationError(errorMessage, response?.status);
  let payload;
  try { payload = await response.json(); } catch { throw new IntegrationError(errorMessage); }
  if (Array.isArray(payload?.errors) && payload.errors.length) throw new IntegrationError(errorMessage);
  return payload;
}
export async function fetchPullReviewThreads({ repo, number, token, fetchImpl = fetch }) {
  repoBase(repo);
  if (!token) return [];
  const [owner, name] = repo.split('/');
  const query = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){
    repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){
      pageInfo{hasNextPage endCursor}
      nodes{id isResolved comments(first:100){nodes{databaseId}}}
    }}}}`;
  const threads = [];
  let cursor = null;
  for (let page = 0; page < 10; page += 1) {
    const payload = await reviewThreadGraphql({
      token, query, variables: { owner, name, number: issueNumber(number), cursor }, fetchImpl,
      errorMessage: 'GitHub review thread request failed',
    });
    const connection = payload?.data?.repository?.pullRequest?.reviewThreads;
    if (!connection || !Array.isArray(connection.nodes)) throw new IntegrationError('GitHub returned invalid review thread data');
    for (const node of connection.nodes) {
      threads.push({
        id: typeof node?.id === 'string' ? node.id : '',
        isResolved: node?.isResolved === true,
        commentIds: (node?.comments?.nodes || []).map(comment => Number(comment?.databaseId)).filter(id => Number.isSafeInteger(id) && id > 0),
      });
    }
    const next = connection.pageInfo?.endCursor;
    if (!connection.pageInfo?.hasNextPage || typeof next !== 'string' || !next) break;
    cursor = next;
  }
  return threads;
}
// Resolving writes to GitHub as the member, so GitHub's own permission model
// decides whether the platform member may resolve this thread.
export async function resolveReviewThread({ threadId, token, fetchImpl = fetch }) {
  const id = requiredString(threadId, 'review thread id');
  requiredString(token, 'GitHub write token');
  const payload = await reviewThreadGraphql({
    token, fetchImpl, errorMessage: 'GitHub review thread update failed',
    query: `mutation($threadId:ID!){ resolveReviewThread(input:{threadId:$threadId}){ thread{ id isResolved } } }`,
    variables: { threadId: id },
  });
  const thread = payload?.data?.resolveReviewThread?.thread;
  if (!thread || thread.id !== id) throw new IntegrationError('GitHub returned invalid review thread data');
  return { id: thread.id, isResolved: thread.isResolved === true };
}
export async function fetchIssueTimeline({ repo, number, token, fetchImpl = fetch }) {
  const { base, request } = reader(repo, token, fetchImpl);
  return paginate(`${base}/issues/${issueNumber(number)}/timeline?per_page=100&page=1`, request, data => data);
}
export async function fetchRepositoryLabels({ repo, token, fetchImpl = fetch }) {
  const { base, request } = reader(repo, token, fetchImpl);
  return paginate(`${base}/labels?per_page=100&page=1`, request, data => data);
}
// The repository payload is the only place GitHub exposes the member's role.
export async function fetchRepositoryPermissions({ repo, token, fetchImpl = fetch }) {
  const { base, request } = reader(repo, token, fetchImpl);
  const { data } = await request(base);
  const permissions = data?.permissions;
  if (!permissions || typeof permissions !== 'object') throw new IntegrationError('GitHub returned invalid repository permissions');
  return { admin: permissions.admin === true, maintain: permissions.maintain === true, push: permissions.push === true, triage: permissions.triage === true, pull: permissions.pull === true };
}
// Replace every label on an issue/PR as the member. GitHub rejects this with 403
// when the member cannot triage the repository, which keeps platform and GitHub
// label permissions identical.
export async function replaceIssueLabels({ repo, number, token, labels, fetchImpl = fetch }) {
  const base = repoBase(repo);
  requiredString(token, 'GitHub write token');
  const payload = (Array.isArray(labels) ? labels : []).map(name => requiredString(name, 'label', 100));
  const headers = {
    Accept: 'application/vnd.github+json', 'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aisbench-triage', Authorization: `Bearer ${token}`,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    let response;
    try {
      response = await fetchImpl(`${base}/issues/${issueNumber(number)}/labels`, {
        method: 'PUT', headers, body: JSON.stringify({ labels: payload }), redirect: 'error', signal: controller.signal,
      });
    } catch {
      throw new IntegrationError('GitHub label update request failed');
    }
    if (!response?.ok) {
      const status = response?.status;
      const error = new IntegrationError(`GitHub label update failed${Number.isInteger(status) ? ` (HTTP ${status})` : ''}`, status);
      if (status === 429 || (status === 403 && response.headers?.get('x-ratelimit-remaining') === '0')) {
        const reset = Number(response.headers?.get('x-ratelimit-reset')) * 1000;
        error.retryAt = Number.isFinite(reset) && reset > Date.now() ? reset : Date.now() + 60000;
      } else if (status === 403) {
        try { if ((await response.text()).includes('OAuth App access restrictions')) error.code = 'GITHUB_ORG_RESTRICTED'; } catch { /* ignore */ }
      }
      throw error;
    }
    let data;
    try { data = await response.json(); } catch { throw new IntegrationError('GitHub returned invalid label data'); }
    if (!Array.isArray(data)) throw new IntegrationError('GitHub returned invalid label data');
    return data.map(label => typeof label?.name === 'string' ? label.name : '').filter(Boolean);
  } finally {
    clearTimeout(timer);
  }
}
export async function fetchIssueDetail({ repo, number, token, fetchImpl = fetch }) {
  const { base, request } = reader(repo, token, fetchImpl);
  const { data } = await request(`${base}/issues/${issueNumber(number)}`);
  if (!data || data.number !== number || !['open', 'closed'].includes(data.state)) throw new IntegrationError('GitHub returned invalid issue data');
  return data;
}
export async function fetchPullRequestDetail({ repo, number, token, fetchImpl = fetch }) {
  const { base, request } = reader(repo, token, fetchImpl);
  const { data } = await request(`${base}/pulls/${issueNumber(number)}`);
  if (!data || data.number !== number) throw new IntegrationError('GitHub returned invalid pull request data');
  return data;
}
export async function fetchPullRequestFiles({ repo, number, token, fetchImpl = fetch }) {
  const { base, request } = reader(repo, token, fetchImpl);
  return paginate(`${base}/pulls/${issueNumber(number)}/files?per_page=100&page=1`, request, data => data);
}
export async function fetchPullCheckRuns({ repo, ref, token, fetchImpl = fetch }) {
  const { base, request } = reader(repo, token, fetchImpl);
  return paginate(`${base}/commits/${refValue(ref)}/check-runs?per_page=100&page=1&filter=latest`, request, data => data.check_runs);
}
export async function fetchCommitStatuses({ repo, ref, token, fetchImpl = fetch }) {
  const { base, request } = reader(repo, token, fetchImpl);
  return paginate(`${base}/commits/${refValue(ref)}/statuses?per_page=100&page=1`, request, data => data);
}

export async function createIssueComment({ repo, number, token, body, fetchImpl = fetch }) {
  const { base } = reader(repo, token, fetchImpl, 20000);
  if (typeof body !== 'string' || !body.trim() || body.length > 65536 || body.includes('\u0000')) throw new IntegrationError('Invalid GitHub comment');
  requiredString(token, 'GitHub write token');
  const headers = { Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aisbench-triage', Authorization: `Bearer ${token}` };
  const { data } = await requestJson(`${base}/issues/${issueNumber(number)}/comments`, {
    fetchImpl, timeoutMs: 20000, headers, method: 'POST', body: JSON.stringify({ body }), label: 'GitHub comment',
  });
  if (!data || !Number.isSafeInteger(data.id) || typeof data.html_url !== 'string' || typeof data.created_at !== 'string') {
    throw new IntegrationError('GitHub returned invalid comment data');
  }
  return data;
}

// Reply inside an existing inline review thread. GitHub has no threaded reply
// for ordinary issue comments, so callers must anchor to a review comment id.
export async function createPullReviewCommentReply({ repo, number, commentId, token, body, fetchImpl = fetch }) {
  const { base } = reader(repo, token, fetchImpl, 20000);
  if (typeof body !== 'string' || !body.trim() || body.length > 65536 || body.includes('\u0000')) throw new IntegrationError('Invalid GitHub review reply');
  requiredString(token, 'GitHub write token');
  if (typeof commentId !== 'string' || !/^[1-9]\d*$/.test(commentId)) throw new IntegrationError('Invalid GitHub review comment id');
  const headers = { Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aisbench-triage', Authorization: `Bearer ${token}` };
  const { data } = await requestJson(`${base}/pulls/${issueNumber(number)}/comments/${commentId}/replies`, {
    fetchImpl, timeoutMs: 20000, headers, method: 'POST', body: JSON.stringify({ body }), label: 'GitHub review reply',
  });
  if (!data || !Number.isSafeInteger(data.id) || typeof data.html_url !== 'string' || typeof data.created_at !== 'string') {
    throw new IntegrationError('GitHub returned invalid review reply data');
  }
  return data;
}

// Submit several line-anchored findings as one COMMENT review. GitHub rejects
// the whole review (422) when any line is outside the diff, so callers should
// validate anchors before publishing.
export async function createPullRequestReview({ repo, number, token, body, comments, fetchImpl = fetch }) {
  const { base } = reader(repo, token, fetchImpl, 20000);
  requiredString(token, 'GitHub write token');
  if (!Array.isArray(comments) || comments.length < 1 || comments.length > 20) throw new IntegrationError('Invalid GitHub review comments');
  const payloadComments = comments.map(comment => {
    if (!comment || typeof comment.path !== 'string' || !comment.path || comment.path.startsWith('/') || comment.path.split('/').includes('..')) throw new IntegrationError('Invalid GitHub review comment path');
    if (!Number.isSafeInteger(comment.line) || comment.line < 1 || comment.line > 1000000) throw new IntegrationError('Invalid GitHub review comment line');
    if (!['LEFT', 'RIGHT'].includes(comment.side)) throw new IntegrationError('Invalid GitHub review comment side');
    if (typeof comment.body !== 'string' || !comment.body.trim() || comment.body.length > 4000) throw new IntegrationError('Invalid GitHub review comment body');
    const entry = { path: comment.path, line: comment.line, side: comment.side, body: comment.body };
    if (comment.start_line !== undefined) {
      if (!Number.isSafeInteger(comment.start_line) || comment.start_line < 1 || comment.start_line > comment.line) throw new IntegrationError('Invalid GitHub review comment start line');
      entry.start_line = comment.start_line;
    }
    return entry;
  });
  const headers = { Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aisbench-triage', Authorization: `Bearer ${token}` };
  const { data } = await requestJson(`${base}/pulls/${issueNumber(number)}/reviews`, {
    fetchImpl, timeoutMs: 20000, headers, method: 'POST', label: 'GitHub review',
    body: JSON.stringify({ body: typeof body === 'string' ? body : '', event: 'COMMENT', comments: payloadComments }),
  });
  if (!data || !Number.isSafeInteger(data.id) || typeof data.html_url !== 'string' || typeof data.state !== 'string') {
    throw new IntegrationError('GitHub returned invalid review data');
  }
  return data;
}

// Re-run all jobs of a GitHub Actions workflow run. The endpoint answers 201
// with an empty body, so requestJson (which requires JSON) cannot be reused.
export async function rerunGitHubWorkflow({ repo, runId, token, fetchImpl = fetch }) {
  const base = repoBase(repo);
  requiredString(token, 'GitHub write token');
  if (!Number.isSafeInteger(runId) || runId < 1) throw new IntegrationError('Invalid workflow run');
  const headers = {
    Accept: 'application/vnd.github+json', 'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aisbench-triage', Authorization: `Bearer ${token}`,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    let response;
    try {
      response = await fetchImpl(`${base}/actions/runs/${runId}/rerun`, {
        method: 'POST', headers, body: JSON.stringify({}), redirect: 'error', signal: controller.signal,
      });
    } catch {
      throw new IntegrationError('GitHub workflow rerun request failed');
    }
    if (!response?.ok) {
      const status = response?.status;
      const error = new IntegrationError(`GitHub workflow rerun failed${Number.isInteger(status) ? ` (HTTP ${status})` : ''}`, status);
      if (status === 429 || (status === 403 && response.headers?.get('x-ratelimit-remaining') === '0')) {
        const reset = Number(response.headers?.get('x-ratelimit-reset')) * 1000;
        error.retryAt = Number.isFinite(reset) && reset > Date.now() ? reset : Date.now() + 60000;
      } else if (status === 403) {
        // Organization-level OAuth App restrictions reject writes before any
        // repository permission check; distinguish it for actionable guidance.
        try { if ((await response.text()).includes('OAuth App access restrictions')) error.code = 'GITHUB_ORG_RESTRICTED'; } catch { /* ignore */ }
      }
      throw error;
    }
    return { ok: true };
  } finally {
    clearTimeout(timer);
  }
}

// Create an issue as the member. GitHub applies no issue-form labels for API
// calls, so the platform must send the template labels explicitly. Members
// without triage can still open an issue but GitHub drops/denies the labels;
// callers surface that instead of silently publishing a template-less issue.
export async function createIssue({ repo, token, title, body, labels = [], fetchImpl = fetch }) {
  const base = repoBase(repo);
  requiredString(token, 'GitHub write token');
  const cleanTitle = requiredString(title, 'issue title', 300).trim();
  if (typeof body !== 'string' || !body.trim() || body.length > 65536 || body.includes('\u0000')) throw new IntegrationError('Invalid GitHub issue body');
  const payloadLabels = (Array.isArray(labels) ? labels : []).map(name => requiredString(name, 'label', 100));
  const headers = {
    Accept: 'application/vnd.github+json', 'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aisbench-triage', Authorization: `Bearer ${token}`,
  };
  const { data } = await requestJson(`${base}/issues`, {
    fetchImpl, timeoutMs: 20000, headers, method: 'POST', label: 'GitHub issue',
    body: JSON.stringify({ title: cleanTitle, body, labels: payloadLabels }),
  });
  if (!data || !Number.isSafeInteger(data.number) || data.number < 1 || typeof data.html_url !== 'string') {
    throw new IntegrationError('GitHub returned invalid issue data');
  }
  return data;
}

// Search existing issues for duplicate detection. The query is always pinned to
// the configured repository and restricted to issues, so an Agent cannot use it
// to read arbitrary repositories.
export async function searchIssues({ repo, token, query, state = 'open', labels = [], perPage = 10, fetchImpl = fetch }) {
  repoBase(repo);
  const terms = [`repo:${repo}`, 'is:issue'];
  if (state === 'open' || state === 'closed') terms.push(`state:${state}`);
  for (const label of (Array.isArray(labels) ? labels : []).slice(0, 5)) terms.push(`label:"${String(label).replace(/"/g, '')}"`);
  const text = typeof query === 'string' ? query.trim() : '';
  if (text) terms.push(text);
  const url = `${API}/search/issues?${new URLSearchParams({ q: terms.join(' '), per_page: String(Math.max(1, Math.min(30, perPage))), sort: 'updated', order: 'desc' })}`;
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aisbench-triage' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const { data } = await requestJson(url, { fetchImpl, timeoutMs: 15000, headers, label: 'GitHub issue search' });
  if (!Array.isArray(data?.items)) throw new IntegrationError('GitHub returned invalid issue search data');
  return data.items.map(item => ({
    number: item.number,
    title: typeof item.title === 'string' ? item.title : '',
    state: typeof item.state === 'string' ? item.state : '',
    url: typeof item.html_url === 'string' ? item.html_url : '',
    body: String(item.body || '').slice(0, 4000),
    labels: strings(item.labels, label => typeof label === 'string' ? label : label?.name),
    updatedAt: item.updated_at || null,
  }));
}

async function requestText(url, { fetchImpl = fetch, headers = {}, timeoutMs = 15000, label = 'GitHub' } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try { response = await fetchImpl(url, { headers, redirect: 'error', signal: controller.signal }); }
    catch { throw new IntegrationError(`${label} network request failed`); }
    if (!response?.ok) {
      const error = new IntegrationError(`${label} request failed${Number.isInteger(response?.status) ? ` (HTTP ${response.status})` : ''}`, response?.status);
      if (response?.status === 404) error.code = 'NOT_FOUND';
      throw error;
    }
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

// Read a single repository file at a pinned ref. Used for Agent skills, where
// evidence must reference the exact text the Agent was told to follow.
export async function fetchRepositoryFile({ repo, path: filePath, ref = '', token, fetchImpl = fetch }) {
  const base = repoBase(repo);
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.startsWith('/') || filePath.split('/').includes('..')) {
    throw new IntegrationError('Invalid GitHub file path');
  }
  const headers = { Accept: 'application/vnd.github.raw', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aisbench-triage' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  const text = await requestText(`${base}/contents/${encodeURIComponent(filePath).replace(/%2F/g, '/')}${query}`, {
    fetchImpl, headers, label: 'GitHub file',
  });
  if (text.length > 300000) throw new IntegrationError('GitHub file is too large');
  return text;
}

export async function fetchLatestCommitSha({ repo, branch = '', token, fetchImpl = fetch }) {
  const { base, request } = reader(repo, token, fetchImpl);
  const url = branch ? `${base}/commits/${encodeURIComponent(branch)}` : `${base}/commits?per_page=1`;
  const { data } = await request(url);
  const sha = Array.isArray(data) ? data[0]?.sha : data?.sha;
  if (typeof sha !== 'string' || !/^[a-fA-F0-9]{7,64}$/.test(sha)) throw new IntegrationError('GitHub returned invalid commit data');
  return sha;
}

// Read the repository's issue forms as raw YAML. Parsing lives in
// server/issue-templates.js so this module stays a transport layer.
export async function fetchIssueTemplateFiles({ repo, token, fetchImpl = fetch }) {
  const base = repoBase(repo);
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aisbench-triage' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let entries;
  try {
    const { data } = await requestJson(`${base}/contents/.github/ISSUE_TEMPLATE`, { fetchImpl, headers, label: 'GitHub issue templates' });
    entries = data;
  } catch (error) {
    if (error?.status === 404 || error?.code === 'NOT_FOUND') return [];
    throw error;
  }
  if (!Array.isArray(entries)) throw new IntegrationError('GitHub returned invalid issue template list');
  const files = entries
    .filter(entry => entry?.type === 'file' && /\.ya?ml$/i.test(String(entry.name)) && String(entry.name).toLowerCase() !== 'config.yml')
    .slice(0, 30);
  const out = [];
  for (const entry of files) {
    const text = await requestText(`${base}/contents/${encodeURIComponent(entry.path).replace(/%2F/g, '/')}`, {
      fetchImpl, headers: { ...headers, Accept: 'application/vnd.github.raw' }, label: `GitHub issue template ${entry.name}`,
    });
    if (text.length > 200000) throw new IntegrationError(`GitHub issue template ${entry.name} is too large`);
    out.push({ name: entry.name, text });
  }
  return out;
}

