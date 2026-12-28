const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

process.env.NODE_ENV = 'test';
const testDbPath = path.resolve(process.cwd(), 'data', 'test_scheduler.db');
process.env.DATABASE_PATH = testDbPath;
process.env.ADMIN_TELEGRAM_ID = '111111';

const { initDatabase, closeDatabase } = require('../src/db');
const { registerMember } = require('../src/services/memberService');
const { getCurrentYearMonth, isAcademicMonth } = require('../src/utils/formatters');
const {
  initScheduler,
  stopScheduler,
  runStartupCatchUp,
  runCronTick,
  getSchedulerStatus,
} = require('../src/services/scheduler');

function cleanup() {
  stopScheduler();
  closeDatabase();
  if (fs.existsSync(testDbPath)) {
    fs.unlinkSync(testDbPath);
  }
}

test('Scheduler & Cron Job Tests', async (t) => {
  cleanup();
  initDatabase();

  registerMember({
    telegramId: '222222',
    fullName: 'Abebe Bikila',
    actorTelegramId: '111111',
  });

  await t.test('1. getCurrentYearMonth returns valid YYYY-MM for Africa/Addis_Ababa and falls back cleanly', () => {
    const ym = getCurrentYearMonth('Africa/Addis_Ababa');
    assert.match(ym, /^\d{4}-\d{2}$/);

    const fallbackYm = getCurrentYearMonth('Invalid/Timezone_Name');
    assert.match(fallbackYm, /^\d{4}-\d{2}$/);
  });

  await t.test('2. initScheduler schedules tasks, runs startup catch-up, and stopScheduler cleans up', () => {
    const mockBot = { telegram: {} };
    initScheduler(mockBot);

    const status = getSchedulerStatus();
    assert.strictEqual(status.timezone, 'Africa/Addis_Ababa');
    assert.strictEqual(status.tasks.rollover, true);
    assert.strictEqual(status.tasks.reminders, true);
    assert.strictEqual(status.tasks.report, true);
    assert.ok(status.lastRun.startupCatchUp);

    stopScheduler();
    const stoppedStatus = getSchedulerStatus();
    assert.strictEqual(stoppedStatus.tasks.rollover, false);
    assert.strictEqual(stoppedStatus.tasks.reminders, false);
    assert.strictEqual(stoppedStatus.tasks.report, false);
  });

  await t.test('3. runStartupCatchUp and runCronTick execute idempotently', async () => {
    const res1 = runStartupCatchUp('Africa/Addis_Ababa');
    assert.ok(res1.month);
    if (isAcademicMonth(res1.month)) {
      assert.strictEqual(res1.skipped, false);
    }

    const tick = await runCronTick();
    assert.strictEqual(tick.ok, true);
    assert.strictEqual(tick.timezone, 'Africa/Addis_Ababa');
    assert.ok(tick.catchUp);
  });

  cleanup();
});
