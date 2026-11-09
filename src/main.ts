// Cloud Run entry point. Configuration is validated at startup, so a bad setting
// fails the deploy (the revision never becomes ready) instead of failing jobs.

import { gcpRuntime, jsonLogger } from './runtime.js';
import { startServer } from './server.js';

const log = jsonLogger();
let server: ReturnType<typeof startServer>;
try {
  server = startServer(gcpRuntime(), log);
} catch (err) {
  log.error('startup failed', { error: (err as Error).message });
  process.exit(1);
}

// Cloud Run sends SIGTERM before stopping an instance; finish in-flight requests.
process.on('SIGTERM', () => {
  log.info('SIGTERM: draining');
  server.close(() => process.exit(0));
});
