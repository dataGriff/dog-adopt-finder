import type { FinderEvent } from '@dogadopt/contracts';
import { createApp } from './app.js';
import { adapters } from './adapters/registry.js';
import { handleBatch } from './consumer.js';
import type { Env } from './env.js';
import { runScheduled } from './run.js';

const app = createApp();

export default {
  fetch: app.fetch,

  // No cron is configured in wrangler.jsonc, so this never fires today.
  // When a schedule is added it runs only the adapters FINDER_LIVE_FETCH names.
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runScheduled(adapters.values(), env));
  },

  async queue(batch: MessageBatch<FinderEvent>, env: Env): Promise<void> {
    await handleBatch(batch, env);
  },
} satisfies ExportedHandler<Env, FinderEvent>;
