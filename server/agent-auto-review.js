import { getSetting, setSetting, addAudit } from './db.js';
import { createTask } from './agent-tasks.js';

// Each member opts in for their own Agent. Off by default, and only newly
// synced open PRs are picked up: the initial baseline sync never floods tasks.
const KEY_PREFIX = 'agentAutoReview:';

export function isAutoReviewEnabled(db, memberId) {
  return getSetting(db, `${KEY_PREFIX}${memberId}`, false) === true;
}

export function setAutoReviewEnabled(db, memberId, enabled) {
  setSetting(db, `${KEY_PREFIX}${memberId}`, enabled === true);
  return enabled === true;
}

export function autoReviewRecipients(db) {
  return db.prepare("SELECT id FROM members WHERE status='active'").all()
    .filter(member => isAutoReviewEnabled(db, member.id));
}

export function createAutoReviewTasks(db, config, newItems) {
  if (!config.agentEnabled) return { created: 0, tasks: [] };
  const prs = (Array.isArray(newItems) ? newItems : []).filter(item => item?.kind === 'pr' && item?.state === 'open');
  if (!prs.length) return { created: 0, tasks: [] };
  const members = autoReviewRecipients(db);
  if (!members.length) return { created: 0, tasks: [] };
  const tasks = [];
  for (const item of prs) {
    for (const member of members) {
      const result = createTask(db, {
        kind: 'item_review', itemId: item.id, repo: item.repo || config.repo, number: item.number,
        memberId: member.id, hint: '新 PR 自动检视',
      });
      if (!result.created) continue;
      tasks.push(result.task);
      addAudit(db, {
        actorId: null, action: 'agent.auto_review.task', targetType: 'agent_task', targetId: result.task.id,
        after: { itemId: item.id, repo: item.repo || config.repo, number: item.number, memberId: member.id },
      });
    }
  }
  return { created: tasks.length, tasks };
}
