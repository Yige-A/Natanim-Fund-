const cron = require('node-cron');
const { config } = require('../config');
const { sendMonthlyReminders } = require('./reminders');
const { ensureMonthlyObligations } = require('./accounting');
const { getCurrentYearMonth, isAcademicMonth } = require('../utils/formatters');
const { postMonthlyReportToStaffGroup } = require('./staffArchive');
const { isTursoConfigured, pushToTurso } = require('./tursoService');

let reminderTask = null;
let rolloverTask = null;
let reportTask = null;
let tursoSyncTask = null;
let keepAliveTask = null;

const schedulerState = {
  initializedAt: null,
  timezone: 'Africa/Addis_Ababa',
  tasks: {
    rollover: false,
    reminders: false,
    report: false,
    tursoSync: false,
    keepAlive: false,
  },
  lastRun: {
    rollover: null,
    reminders: null,
    report: null,
    tursoSync: null,
    keepAlive: null,
    startupCatchUp: null,
  },
  lastError: null,
};

function runStartupCatchUp(timezone = config.timezone || 'Africa/Addis_Ababa') {
  try {
    const currentMonth = getCurrentYearMonth(timezone);
    if (!isAcademicMonth(currentMonth)) {
      schedulerState.lastRun.startupCatchUp = {
        at: new Date().toISOString(),
        month: currentMonth,
        skipped: true,
        reason: 'vacation_month',
      };
      return { skipped: true, month: currentMonth, created: 0 };
    }

    const created = ensureMonthlyObligations(currentMonth);
    schedulerState.lastRun.startupCatchUp = {
      at: new Date().toISOString(),
      month: currentMonth,
      created,
    };
    if (created > 0) {
      console.log(`[Scheduler] Startup catch-up created ${created} missing obligations for ${currentMonth}`);
    }
    return { skipped: false, month: currentMonth, created };
  } catch (err) {
    schedulerState.lastError = `startupCatchUp: ${err.message}`;
    console.warn('[Scheduler] Startup catch-up warning:', err.message);
    return { error: err.message };
  }
}

async function runCronTick() {
  const timezone = config.timezone || 'Africa/Addis_Ababa';
  const catchUp = runStartupCatchUp(timezone);
  let tursoResult = null;

  if (isTursoConfigured()) {
    try {
      tursoResult = await pushToTurso();
      schedulerState.lastRun.tursoSync = new Date().toISOString();
    } catch (err) {
      schedulerState.lastError = `cronTickTurso: ${err.message}`;
      tursoResult = { synced: false, error: err.message };
    }
  }

  return {
    ok: true,
    timestamp: new Date().toISOString(),
    timezone,
    catchUp,
    tursoResult,
  };
}

function initScheduler(bot) {
  // If already running, stop previous tasks to avoid duplicates on reload
  stopScheduler();

  const timezone = config.timezone || 'Africa/Addis_Ababa';
  const cronExpr = config.reminderCronSchedule || '0 9 5 * *';

  schedulerState.initializedAt = new Date().toISOString();
  schedulerState.timezone = timezone;
  schedulerState.lastError = null;

  console.log(`[Scheduler] Initializing background tasks with timezone: ${timezone}`);

  // Run immediate idempotent catch-up for current month obligations on startup/wake
  runStartupCatchUp(timezone);

  // 1. Monthly Rollover Task: Runs at 00:05 on the 1st of every month to ensure obligations exist
  try {
    rolloverTask = cron.schedule('5 0 1 * *', () => {
      try {
        const currentMonth = getCurrentYearMonth(timezone);
        schedulerState.lastRun.rollover = new Date().toISOString();
        if (!isAcademicMonth(currentMonth)) {
          console.log(`[Scheduler] Skipping obligation rollover for vacation month: ${currentMonth} (Academic active: Oct–Jun / ጥቅምት–ሰኔ)`);
          return;
        }
        console.log(`[Scheduler] Generating obligations for new month: ${currentMonth}`);
        const count = ensureMonthlyObligations(currentMonth);
        console.log(`[Scheduler] Created ${count} obligations for month ${currentMonth}`);
      } catch (err) {
        schedulerState.lastError = `rollover: ${err.message}`;
        console.error('[Scheduler Error] Monthly obligation rollover failed:', err.message);
      }
    }, {
      timezone,
    });
    schedulerState.tasks.rollover = true;
  } catch (err) {
    schedulerState.lastError = `rolloverSchedule: ${err.message}`;
    console.error('[Scheduler] Failed to schedule rollover task:', err.message);
  }

  // 2. Automated Payment Reminder Task
  if (cron.validate(cronExpr)) {
    try {
      reminderTask = cron.schedule(cronExpr, async () => {
        try {
          const currentMonth = getCurrentYearMonth(timezone);
          schedulerState.lastRun.reminders = new Date().toISOString();
          if (!isAcademicMonth(currentMonth)) {
            console.log(`[Scheduler] Skipping automated payment reminders for vacation month: ${currentMonth}`);
            return;
          }
          console.log(`[Scheduler] Executing scheduled monthly reminders for ${currentMonth}...`);
          const res = await sendMonthlyReminders({
            bot,
            yearMonth: currentMonth,
            sentBy: 'SYSTEM_SCHEDULER',
            force: false,
          });
          console.log(`[Scheduler] Reminders sent: ${res.sentCount}, blocked: ${res.blockedCount}, failed: ${res.failedCount}, skipped: ${res.skippedCooldownCount}`);
        } catch (err) {
          schedulerState.lastError = `reminders: ${err.message}`;
          console.error('[Scheduler Error] Automated reminder job failed:', err.message);
        }
      }, {
        timezone,
      });
      schedulerState.tasks.reminders = true;
      console.log(`[Scheduler] Reminder task scheduled (${cronExpr}) in ${timezone}`);
    } catch (err) {
      schedulerState.lastError = `reminderSchedule: ${err.message}`;
      console.error('[Scheduler] Failed to schedule reminder task:', err.message);
    }
  } else {
    console.warn(`[Scheduler Warning] Invalid cron expression: "${cronExpr}". Scheduled reminders disabled.`);
  }

  // 3. Automated Monthly Financial Report Auto-Post to Staff Group
  // Runs at 18:00 on the 28th of every month (Addis Ababa timezone)
  try {
    reportTask = cron.schedule('0 18 28 * *', async () => {
      try {
        const currentMonth = getCurrentYearMonth(timezone);
        schedulerState.lastRun.report = new Date().toISOString();
        if (!isAcademicMonth(currentMonth)) {
          console.log(`[Scheduler] Skipping monthly report for vacation month: ${currentMonth}`);
          return;
        }
        console.log(`[Scheduler] Auto-posting monthly financial report for ${currentMonth} to staff group...`);
        const res = await postMonthlyReportToStaffGroup(bot.telegram, currentMonth);
        console.log(`[Scheduler] Monthly report auto-post result:`, res);
      } catch (err) {
        schedulerState.lastError = `report: ${err.message}`;
        console.error('[Scheduler Error] Monthly report auto-post failed:', err.message);
      }
    }, {
      timezone,
    });
    schedulerState.tasks.report = true;
    console.log(`[Scheduler] Monthly report auto-post scheduled (0 18 28 * *) in ${timezone}`);
  } catch (err) {
    schedulerState.lastError = `reportSchedule: ${err.message}`;
    console.error('[Scheduler] Failed to schedule monthly report task:', err.message);
  }

  // 4. Automated Turso Cloud Database Backup Sync
  // Runs every 5 minutes if Turso is configured
  if (isTursoConfigured()) {
    try {
      tursoSyncTask = cron.schedule('*/5 * * * *', async () => {
        try {
          const res = await pushToTurso();
          schedulerState.lastRun.tursoSync = new Date().toISOString();
          if (res.synced) {
            console.log(`[Turso] Automated 5-min cloud sync: ${res.totalRowsPushed} rows backed up.`);
          }
        } catch (err) {
          schedulerState.lastError = `tursoSync: ${err.message}`;
          console.warn('[Turso] Automated periodic sync warning:', err.message);
        }
      }, {
        timezone,
      });
      schedulerState.tasks.tursoSync = true;
      console.log('[Scheduler] Turso cloud backup sync task scheduled (every 5 minutes)');
    } catch (err) {
      schedulerState.lastError = `tursoSyncSchedule: ${err.message}`;
      console.error('[Scheduler] Failed to schedule Turso sync task:', err.message);
    }
  }

  // 5. Optional Keep-Alive Ping for Render / Cloud Platforms (every 10 minutes)
  const externalUrl = (process.env.RENDER_EXTERNAL_URL || process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (externalUrl && !config.isTest) {
    try {
      keepAliveTask = cron.schedule('*/10 * * * *', async () => {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 8000);
          await fetch(`${externalUrl}/health`, { method: 'GET', signal: controller.signal });
          clearTimeout(timer);
          schedulerState.lastRun.keepAlive = new Date().toISOString();
        } catch (err) {
          console.warn('[Scheduler] Keep-alive ping warning:', err.message);
        }
      }, {
        timezone,
      });
      schedulerState.tasks.keepAlive = true;
      console.log(`[Scheduler] Keep-alive ping scheduled (*/10 * * * *) -> ${externalUrl}/health`);
    } catch (err) {
      console.warn('[Scheduler] Failed to schedule keep-alive task:', err.message);
    }
  }
}

function stopScheduler() {
  if (rolloverTask) {
    rolloverTask.stop();
    rolloverTask = null;
  }
  if (reminderTask) {
    reminderTask.stop();
    reminderTask = null;
  }
  if (reportTask) {
    reportTask.stop();
    reportTask = null;
  }
  if (tursoSyncTask) {
    tursoSyncTask.stop();
    tursoSyncTask = null;
  }
  if (keepAliveTask) {
    keepAliveTask.stop();
    keepAliveTask = null;
  }
  schedulerState.tasks = {
    rollover: false,
    reminders: false,
    report: false,
    tursoSync: false,
    keepAlive: false,
  };
}

function getSchedulerStatus() {
  return {
    ...schedulerState,
    tasks: { ...schedulerState.tasks },
    lastRun: { ...schedulerState.lastRun },
  };
}

module.exports = {
  initScheduler,
  stopScheduler,
  runStartupCatchUp,
  runCronTick,
  getSchedulerStatus,
};
