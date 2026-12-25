import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../server/db.js';
import { createServices } from '../server/services.js';
import { loadConfig } from '../server/config.js';
import { normalizeIssue } from '../server/integrations/github.js';
import { listConversation, syncItemConversation } from '../server/conversation.js';
import { listLabels } from '../server/labels.js';
import { configForTests, httpFixture } from './helpers.js';

const SECONDARY = 'AISBench/autoeval-platform';

test('GITHUB_REPOS configures multiple repositories with the primary first', () => {
  const config = loadConfig({
    DEMO_MODE: 'true',
    GITHUB_REPO: 'AISBench/benchmark',
    GITHUB_REPOS: `${SECONDARY}, AISBench/benchmark, ${SECONDARY}`,
  });
  assert.deepEqual(config.repos, ['AISBench/benchmark', SECONDARY]);
  assert.equal(config.repo, 'AISBench/benchmark');
  assert.throws(() => loadConfig({ DEMO_MODE: 'true', GITHUB_REPOS: 'not-a-repo' }), /GITHUB_REPO/);
});

test('sync stores each repository separately and keeps per-repo labels, conversations and webhooks', async t => {
  const db = openDatabase(':memory:'); t.after(() => db.close());
  const config = configForTests({ githubToken: 'read-token', repos: ['AISBench/benchmark', SECONDARY] });
  const issue = (number, repo) => normalizeIssue({
    number, state: 'open', title: `${repo} #${number}`, body: '',
    html_url: `https://github.com/${repo}/issues/${number}`,
    user: { id: 501, login: 'alice' }, labels: [], assignees: [],
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z',
  }, null, { repo, primaryRepo: config.repo });
  const snapshots = {
    'AISBench/benchmark': [issue(1, 'AISBench/benchmark'), issue(2, 'AISBench/benchmark')],
    [SECONDARY]: [issue(1, SECONDARY), issue(3, SECONDARY)],
  };
  const services = createServices(db, config, {
    fetchItems: async ({ repo }) => snapshots[repo],
    fetchLabels: async ({ repo }) => repo === 'AISBench/benchmark'
      ? [{ name: 'bug', color: 'd73a4a' }]
      : [{ name: 'bug', color: '00ff00' }, { name: 'evaluation', color: '0000ff' }],
    sendMessage: async () => {},
  });

  const result = await services.sync();
  assert.equal(result.count, 4, 'both repositories are synced');
  const rows = db.prepare('SELECT id,number,repository_id FROM items ORDER BY repository_id,number').all();
  assert.deepEqual(rows.map(row => [row.id, row.repository_id]), [
    ['github:AISBench:autoeval-platform:1', SECONDARY],
    ['github:AISBench:autoeval-platform:3', SECONDARY],
    ['github:1', 'AISBench/benchmark'],
    ['github:2', 'AISBench/benchmark'],
  ], 'duplicate issue numbers stay distinct across repositories');
  assert.equal(listLabels(db, 'AISBench/benchmark').find(label => label.name === 'bug').color, 'd73a4a');
  assert.equal(listLabels(db, SECONDARY).find(label => label.name === 'bug').color, '00ff00');
  assert.deepEqual(listLabels(db, SECONDARY).map(label => label.name).sort(), ['bug', 'evaluation']);

  const requested = [];
  const fetchImpl = async url => {
    requested.push(String(url));
    if (String(url).endsWith('/graphql')) {
      return new Response(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  await syncItemConversation(db, config, 'github:AISBench:autoeval-platform:1', { force: true, fetchImpl });
  assert.ok(requested.length > 0);
  assert.ok(requested.every(url => url.includes(`/repos/${SECONDARY}/`)), 'conversation requests use the item repository');
  assert.ok(!requested.some(url => url.includes('/repos/AISBench/benchmark/')));

  await services.onWebhook({
    repository: { full_name: SECONDARY },
    issue: { number: 1 },
    action: 'created',
    comment: { id: 9001, body: 'secondary comment', user: { id: 777, login: 'bob' }, created_at: '2026-01-03T00:00:00Z', updated_at: '2026-01-03T00:00:00Z', html_url: `https://github.com/${SECONDARY}/issues/1#issuecomment-9001` },
  }, 'delivery-secondary-1', 'issue_comment');
  const secondaryMessages = listConversation(db, config, 'github:AISBench:autoeval-platform:1', 'missing-member').messages;
  assert.ok(secondaryMessages.some(message => message.body === 'secondary comment'));
  const benchmarkMessages = listConversation(db, config, 'github:1', 'missing-member').messages;
  assert.ok(!benchmarkMessages.some(message => message.body === 'secondary comment'), 'the same issue number in another repository is untouched');
});

test('dashboard, task list, search and label APIs filter by repository', async t => {
  const f = await httpFixture(t, { config: { demo: true, repos: ['AISBench/benchmark', SECONDARY] } });
  f.db.prepare('INSERT INTO items(id,number,data,repository_id) VALUES (?,?,?,?)').run(
    'github:AISBench:autoeval-platform:1', 1,
    JSON.stringify({
      id: 'github:AISBench:autoeval-platform:1', number: 1, kind: 'issue', state: 'open', title: 'Autoeval item', body: '',
      url: `https://github.com/${SECONDARY}/issues/1`, author: 'alice', assignees: [], reviewers: [], labels: ['bug'],
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    }), SECONDARY,
  );
  f.db.prepare('INSERT OR REPLACE INTO repository_labels(repo,name,color,description,updated_at) VALUES (?,?,?,?,?)').run(SECONDARY, 'eval', 'ff0000', '', new Date().toISOString());
  const c = f.client('demo-admin');

  const session = await c.request('/api/session');
  assert.deepEqual(session.data.repos, ['AISBench/benchmark', SECONDARY]);
  const benchmark = await c.request('/api/items?state=open&repo=AISBench/benchmark');
  const secondary = await c.request('/api/items?state=open&repo=AISBench%2Fautoeval-platform');
  assert.ok(benchmark.data.items.length >= 4);
  assert.ok(benchmark.data.items.every(item => item.repo === 'AISBench/benchmark'));
  assert.ok(benchmark.data.items.some(item => item.id === 'github:9000'));
  assert.deepEqual(secondary.data.items.map(item => item.id), ['github:AISBench:autoeval-platform:1']);
  assert.equal(secondary.data.items[0].repo, SECONDARY);

  const dashboard = await c.request('/api/dashboard?repo=AISBench%2Fautoeval-platform');
  assert.equal(dashboard.data.stats.openIssues, 1);
  assert.equal(dashboard.data.items.length, 1);
  assert.equal(dashboard.data.repo, SECONDARY);

  const labels = await c.request('/api/labels?repo=AISBench%2Fautoeval-platform');
  assert.deepEqual(labels.data.labels.map(label => label.name), ['eval']);
  assert.equal(labels.data.repo, SECONDARY);

  const search = await c.request('/api/items/search?q=Autoeval&repo=AISBench%2Fautoeval-platform');
  assert.deepEqual(search.data.items.map(item => item.id), ['github:AISBench:autoeval-platform:1']);
});
