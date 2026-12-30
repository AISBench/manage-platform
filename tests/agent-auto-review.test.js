import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, setSetting } from '../server/db.js';
import { createServices } from '../server/services.js';
import { isAutoReviewEnabled, setAutoReviewEnabled } from '../server/agent-auto-review.js';
import { addTestMember, configForTests, httpFixture, testItem } from './helpers.js';

const pr = (number, extra = {}) => testItem({
  id: `github:${number}`, number, kind: 'pr', state: 'open', title: `PR ${number}`,
  url: `https://github.com/AISBench/benchmark/pull/${number}`, ...extra,
});
const issue = (number, extra = {}) => testItem({
  id: `github:${number}`, number, kind: 'issue', state: 'open', title: `Issue ${number}`,
  url: `https://github.com/AISBench/benchmark/issues/${number}`, ...extra,
});
const tasks = db => db.prepare('SELECT * FROM agent_tasks ORDER BY number, member_id').all();

test('auto review setting is off by default and persists per member through the settings API', async t => {
  const f = await httpFixture(t, { seed: false });
  const alice = addTestMember(f.db, { githubId: '501', login: 'alice' });
  const bob = addTestMember(f.db, { githubId: '502', login: 'bob' });
  const aliceSession = f.client(alice.id), bobSession = f.client(bob.id);
  await aliceSession.request('/api/session');
  await bobSession.request('/api/session');

  assert.equal(isAutoReviewEnabled(f.db, alice.id), false);
  assert.deepEqual((await aliceSession.request('/api/agent/settings')).data, { autoReviewNewPr: false });

  const enabled = await aliceSession.request('/api/agent/settings', 'PUT', { autoReviewNewPr: true });
  assert.equal(enabled.status, 200);
  assert.deepEqual(enabled.data, { autoReviewNewPr: true });
  assert.deepEqual((await aliceSession.request('/api/agent/settings')).data, { autoReviewNewPr: true });
  assert.deepEqual((await bobSession.request('/api/agent/settings')).data, { autoReviewNewPr: false }, 'setting is scoped to the member');

  const audit = f.db.prepare("SELECT action,actor_member_id,target_id FROM audit_logs WHERE action='agent.settings.update'").all();
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor_member_id, alice.id);
  assert.equal(audit[0].target_id, alice.id);

  const disabled = await aliceSession.request('/api/agent/settings', 'PUT', { autoReviewNewPr: false });
  assert.equal(disabled.status, 200);
  assert.deepEqual(disabled.data, { autoReviewNewPr: false });
  assert.equal(isAutoReviewEnabled(f.db, alice.id), false);

  assert.equal((await aliceSession.request('/api/agent/settings', 'PUT', { autoReviewNewPr: 'yes' })).status, 400);
  assert.equal((await aliceSession.request('/api/agent/settings', 'PUT', { autoReviewNewPr: true, extra: 1 })).status, 400);
  assert.equal((await aliceSession.request('/api/agent/settings?x=1')).status, 400);
});

test('auto review settings routes are unavailable when agent access is disabled', async t => {
  const f = await httpFixture(t, { seed: false, config: { agentEnabled: false } });
  const alice = addTestMember(f.db, { githubId: '501', login: 'alice' });
  const session = f.client(alice.id);
  await session.request('/api/session');
  assert.equal((await session.request('/api/agent/settings')).status, 404);
  assert.equal((await session.request('/api/agent/settings', 'PUT', { autoReviewNewPr: true })).status, 404);
});

test('new open PRs create one queued item_review task for each opted-in active member', async t => {
  const db = openDatabase(':memory:'); t.after(() => db.close());
  const alice = addTestMember(db, { githubId: '501', login: 'alice' });
  const bob = addTestMember(db, { githubId: '502', login: 'bob' });
  const carol = addTestMember(db, { githubId: '503', login: 'carol', status: 'disabled' });
  setSetting(db, 'rules', { enabled: false, staleHours: 48, reminderCooldownHours: 24 });
  setAutoReviewEnabled(db, alice.id, true);
  setAutoReviewEnabled(db, carol.id, true);
  let snapshot = [pr(800)];
  const config = configForTests({ agentEnabled: true });
  const services = createServices(db, config, {
    fetchItems: async () => snapshot, fetchLabels: async () => [],
  });

  await services.sync();
  assert.equal(tasks(db).length, 0, 'baseline sync must not backfill tasks');

  snapshot = [...snapshot, pr(901, { author: 'bob', authorId: '502' }), issue(902), pr(903, { state: 'closed' })];
  await services.sync();
  let rows = tasks(db);
  assert.equal(rows.length, 1, 'only opted-in active members get a task for a new open PR');
  assert.equal(rows[0].member_id, alice.id);
  assert.equal(rows[0].kind, 'item_review');
  assert.equal(rows[0].status, 'queued');
  assert.equal(rows[0].item_id, 'github:901');
  assert.equal(rows[0].number, 901);
  assert.equal(rows[0].repo, config.repo);
  assert.equal(rows[0].hint, '新 PR 自动检视');
  assert.ok(Date.parse(rows[0].expires_at) > Date.now());
  assert.equal(rows.some(row => row.member_id === bob.id), false);

  await services.sync();
  assert.equal(tasks(db).length, 1, 're-syncing the same PR is idempotent');

  snapshot = [...snapshot, pr(904)];
  await services.sync();
  rows = tasks(db);
  assert.deepEqual(rows.map(row => row.number), [901, 904]);

  setAutoReviewEnabled(db, alice.id, false);
  snapshot = [...snapshot, pr(905)];
  await services.sync();
  assert.deepEqual(tasks(db).map(row => row.number), [901, 904], 'turning the switch off stops new tasks only');

  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='agent.auto_review.task'").get().n, 2);
});

test('no auto review tasks are created when agent access is disabled', async t => {
  const db = openDatabase(':memory:'); t.after(() => db.close());
  const alice = addTestMember(db, { githubId: '501', login: 'alice' });
  setSetting(db, 'rules', { enabled: false, staleHours: 48, reminderCooldownHours: 24 });
  setAutoReviewEnabled(db, alice.id, true);
  let snapshot = [];
  const services = createServices(db, configForTests({ agentEnabled: false }), {
    fetchItems: async () => snapshot, fetchLabels: async () => [],
  });
  await services.sync();
  snapshot = [pr(910)];
  await services.sync();
  assert.equal(tasks(db).length, 0);
});

test('auto review tasks carry each PR repository when multiple repositories are configured', async t => {
  const db = openDatabase(':memory:'); t.after(() => db.close());
  const alice = addTestMember(db, { githubId: '501', login: 'alice' });
  setSetting(db, 'rules', { enabled: false, staleHours: 48, reminderCooldownHours: 24 });
  setAutoReviewEnabled(db, alice.id, true);
  const secondary = 'AISBench/autoeval-platform';
  const config = configForTests({ agentEnabled: true, repos: ['AISBench/benchmark', secondary] });
  const snapshots = { 'AISBench/benchmark': [], [secondary]: [] };
  const services = createServices(db, config, {
    fetchItems: async ({ repo }) => snapshots[repo], fetchLabels: async () => [],
  });
  await services.sync();
  snapshots['AISBench/benchmark'] = [pr(930)];
  snapshots[secondary] = [pr(931, { id: `github:AISBench:autoeval-platform:931`, repo: secondary, url: `https://github.com/${secondary}/pull/931` })];
  await services.sync();
  const rows = tasks(db).sort((a, b) => a.number - b.number);
  assert.deepEqual(rows.map(row => [row.number, row.repo, row.member_id]), [
    [930, 'AISBench/benchmark', alice.id],
    [931, secondary, alice.id],
  ]);
});

test('webhook discovery of an unknown PR syncs and creates auto review tasks', async t => {
  const db = openDatabase(':memory:'); t.after(() => db.close());
  const alice = addTestMember(db, { githubId: '501', login: 'alice' });
  const config = configForTests({ agentEnabled: true });
  setSetting(db, 'rules', { enabled: false, staleHours: 48, reminderCooldownHours: 24 });
  setAutoReviewEnabled(db, alice.id, true);
  let snapshot = [];
  const services = createServices(db, config, {
    fetchItems: async () => snapshot, fetchLabels: async () => [],
  });
  await services.sync();
  snapshot = [pr(920)];
  await services.onWebhook({
    repository: { full_name: config.repo }, action: 'opened',
    pull_request: { number: 920 }, sender: { id: 777, login: 'dave' },
  }, 'delivery-920', 'pull_request');
  const rows = tasks(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].member_id, alice.id);
  assert.equal(rows[0].number, 920);
  assert.equal(rows[0].status, 'queued');
});
