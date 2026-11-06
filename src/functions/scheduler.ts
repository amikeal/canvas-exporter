import { app, type InvocationContext, type Timer } from '@azure/functions';
import { newRunId, scheduleRun } from '../pipeline.js';
import { contextLogger, runtime } from '../runtime.js';

// Schedule comes from the HARVEST_SCHEDULE app setting (NCRONTAB, UTC),
// e.g. "0 0 6 * * 0" = Sundays 06:00 UTC.
app.timer('scheduler', {
  schedule: '%HARVEST_SCHEDULE%',
  runOnStartup: false,
  handler: async (_timer: Timer, ctx: InvocationContext) => {
    const { deps, canvas } = runtime();
    if (!canvas.termIds.length) {
      ctx.warn('CANVAS_TERM_IDS is empty; nothing to export');
      return;
    }
    await scheduleRun({ ...deps, log: contextLogger(ctx) }, canvas.accountId, canvas.termIds, newRunId(deps.now()));
  },
});
