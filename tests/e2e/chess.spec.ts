import { expect, test, type Page } from '@playwright/test';

async function clickSquare(page: Page, sq: string) {
  const box = await page.locator('#boardWrap').boundingBox();
  if (!box) throw new Error('board not visible');
  const f = 'abcdefgh'.indexOf(sq[0]);
  const r = Number(sq[1]) - 1;
  await page.mouse.click(
    box.x + ((f + 0.5) / 8) * box.width,
    box.y + ((7 - r + 0.5) / 8) * box.height,
  );
}

async function move(page: Page, from: string, to: string) {
  await clickSquare(page, from);
  await page.waitForTimeout(150);
  await clickSquare(page, to);
}

function clockSeconds(text: string): number {
  const m = text.match(/(\d+):(\d+(?:\.\d+)?)/);
  if (!m) throw new Error(`bad clock: ${text}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

async function seedSave(page: Page, save: Record<string, unknown>) {
  await page.goto('/');
  await page.evaluate((s) => localStorage.setItem('yc-game', JSON.stringify(s)), save);
  await page.reload();
  await expect(page.locator('#resumeBtn')).toBeVisible();
  await page.locator('#resumeBtn').click();
}

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  (page as unknown as { _errors: string[] })._errors = errors;
});

test.afterEach(async ({ page }) => {
  expect((page as unknown as { _errors: string[] })._errors).toEqual([]);
});

test('setup screen first; clock runs always: learning mode and other tabs', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#setupCard')).toBeVisible();
  await expect(page.locator('#startBtn')).toBeVisible();
  const before = await page.locator('#clockBot').innerText();
  await page.waitForTimeout(1500);
  expect(await page.locator('#clockBot').innerText()).toBe(before); // no clock before start

  await page.locator('#tcGrid button[data-tc="10+5"]').click();
  await page.locator('#coachSeg button[data-coach="1"]').click();
  await page.locator('#startBtn').click();
  await expect(page.locator('#gamePanel')).toBeVisible();

  await move(page, 'e2', 'e4');
  // Yasmin replies, then it is Mohamed's turn with learning mode on.
  await expect(page.locator('#status')).toHaveText(/دورك/, { timeout: 30_000 });
  await expect(page.locator('#coachCard')).toBeVisible();
  await expect(page.locator('#clockNote')).toContainText('الساعة تجري');

  const t1 = clockSeconds(await page.locator('#clockBot').innerText());
  await page.waitForTimeout(2200);
  const t2 = clockSeconds(await page.locator('#clockBot').innerText());
  expect(t1 - t2).toBeGreaterThanOrEqual(1.8); // learning mode no longer pauses

  await page.locator('#tabTrain').click();
  await page.waitForTimeout(2200);
  await page.locator('#tabGame').click();
  const t3 = clockSeconds(await page.locator('#clockBot').innerText());
  expect(t2 - t3).toBeGreaterThanOrEqual(1.8); // other tabs no longer pause either

  // Share copies the game and says to paste it in the chat.
  await page.locator('#shareBtn').click();
  await expect(page.locator('#shareMsg')).toContainText('اتنسخت المباراة');
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip).toContain('PGN:');
  expect(clip).toContain('e4');

  // Resign ends the game and stops the clock.
  page.once('dialog', (d) => d.accept());
  await page.locator('#resignBtn').click();
  await expect(page.locator('#resultBanner')).toBeVisible();
  await expect(page.locator('#resultTitle')).toHaveText('Yasmin Won');
  const end1 = await page.locator('#clockBot').innerText();
  await page.waitForTimeout(1300);
  expect(await page.locator('#clockBot').innerText()).toBe(end1);
});

test('complete game to checkmate, analysis stats, style exercise, GIF', async ({ page }) => {
  await seedSave(page, {
    v: 2,
    pgn: '1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6',
    fen: '',
    playerColor: 'w',
    colorChoice: 'w',
    level: 800,
    tcId: 'none',
    clocks: { w: 0, b: 0 },
    coach: false,
    over: false,
    orientation: 'w',
  });
  await move(page, 'h5', 'f7'); // Qxf7#
  await expect(page.locator('#resultTitle')).toHaveText('You Won!');
  await expect(page.locator('#resultSub')).toContainText('checkmate');

  await page.locator('#resultReview').click();
  await expect(page.locator('.rvTable')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('.rvAccNum').first()).not.toHaveText('—');

  await page.locator('#tabStyle').click();
  await expect(page.locator('#styleCard')).toContainText('التمرين الصعب', { timeout: 60_000 });

  await page.locator('#tabGame').click();
  await page.locator('#gifBtn').click();
  const download = page.waitForEvent('download', { timeout: 60_000 });
  await page.locator('#gifGo').click();
  expect((await download).suggestedFilename()).toContain('.gif');
});

test('flag fall in learning mode loses on time; refresh keeps clocks', async ({ page }) => {
  await seedSave(page, {
    v: 2,
    pgn: '1. e4 e5',
    fen: '',
    playerColor: 'w',
    colorChoice: 'w',
    level: 800,
    tcId: '1+0',
    clocks: { w: 1.4, b: 60 },
    coach: true,
    over: false,
    orientation: 'w',
  });
  await expect(page.locator('#resultTitle')).toHaveText('Yasmin Won', { timeout: 15_000 });
  await expect(page.locator('#resultSub')).toContainText('time');

  // Absence does not steal time: saved clocks resume as they were.
  await seedSave(page, {
    v: 2,
    pgn: '1. e4 e5',
    fen: '',
    playerColor: 'w',
    colorChoice: 'w',
    level: 800,
    tcId: '10+5',
    clocks: { w: 300, b: 300 },
    coach: false,
    over: false,
    orientation: 'w',
  });
  const resumed = clockSeconds(await page.locator('#clockBot').innerText());
  expect(resumed).toBeGreaterThan(295);
  expect(resumed).toBeLessThanOrEqual(300);
});
