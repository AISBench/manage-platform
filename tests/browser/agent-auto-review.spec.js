import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: '演示管理员登录', exact: true }).click();
  await page.waitForURL('**/workspace');
});

test('new PR auto review toggle is off by default and persists manual opt-in', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: 'Agent 接入', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Agent 接入', exact: true })).toBeVisible();

  const panel = page.locator('section.agent-panel').filter({ has: page.getByRole('heading', { name: '新 PR 自动检视', exact: true }) });
  await expect(panel).toBeVisible();
  const toggle = panel.getByRole('checkbox');
  await expect(toggle).not.toBeChecked();
  await expect(panel.getByText('未开启', { exact: true })).toBeVisible();

  const enabled = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().endsWith('/api/agent/settings'));
  await toggle.check();
  expect((await enabled).status()).toBe(200);
  await expect(toggle).toBeChecked();
  await expect(panel.getByText('已开启', { exact: true })).toBeVisible();

  await page.reload();
  await page.getByRole('button', { name: 'Agent 接入', exact: true }).click();
  const reloaded = page.locator('section.agent-panel').filter({ has: page.getByRole('heading', { name: '新 PR 自动检视', exact: true }) });
  await expect(reloaded.getByRole('checkbox')).toBeChecked();

  const disabled = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().endsWith('/api/agent/settings'));
  await reloaded.getByRole('checkbox').uncheck();
  expect((await disabled).status()).toBe(200);
  await expect(reloaded.getByText('未开启', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'Agent 接入', exact: true }).click();
  await expect(page.locator('section.agent-panel').filter({ has: page.getByRole('heading', { name: '新 PR 自动检视', exact: true }) }).getByRole('checkbox')).not.toBeChecked();
  expect(errors).toEqual([]);
});
