import type { Fetcher } from './types.js';

export class FixtureRunsDisabledError extends Error {
  constructor() {
    super('fixture runs are disabled: fixtures describe invented dogs, so ALLOW_FIXTURE_RUNS=true is for development only');
    this.name = 'FixtureRunsDisabledError';
  }
}

/** Serves saved HTML keyed by absolute URL. Never touches the network. */
export class FixtureFetcher implements Fetcher {
  constructor(private readonly fixtures: Record<string, string>) {}

  async fetchText(url: string): Promise<string> {
    const html = this.fixtures[url];
    if (html === undefined) throw new Error(`no fixture for ${url}`);
    return html;
  }
}

/** The one gate on fixture runs. A missing setting refuses, so production is safe by default. */
export function createFixtureFetcher(env: { ALLOW_FIXTURE_RUNS?: string }, fixtures: Record<string, string>): FixtureFetcher {
  if (env.ALLOW_FIXTURE_RUNS !== 'true') throw new FixtureRunsDisabledError();
  return new FixtureFetcher(fixtures);
}
