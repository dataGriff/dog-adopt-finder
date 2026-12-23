# dog-adopt-finder

A Cloudflare Worker that captures the dogs listed on each rescue website as a snapshot and posts it to the [Dogs API](https://github.com/dataGriff/dog-adopt-api). It implements the `finder` service of [dog-adopt-spec](https://github.com/dataGriff/dog-adopt-spec): the AsyncAPI under `services/finder/asyncapi` and the acceptance criteria in `services/finder/features/capture-snapshot.feature`.

## Set up, not switched on

Whether scraping rescue websites is acceptable has not been decided. This repository is built so that question can be answered later without touching the code, and so nothing happens by accident in the meantime:

| Guard | State |
| --- | --- |
| Schedule | `triggers.crons` is empty in `wrangler.jsonc`. The scheduled handler exists but nothing fires it. When it does fire, it skips every adapter that is not live. |
| Live fetching | Off. A run in live mode fails with "live fetching is disabled" unless the var `FINDER_LIVE_FETCH`, a comma-separated list, names that adapter. |
| Fixtures | **Synthetic.** The HTML under `src/adapters/*/fixtures` was written by hand to match the selectors the previous implementation parsed. No rescue website was fetched to build it. They describe invented dogs, so a fixture run fails unless `ALLOW_FIXTURE_RUNS` is `true`, which belongs in `.dev.vars` only. The API refuses fixture snapshots in production as well. |
| Running | Only by hand: `POST /run/:adapter`, protected by a bearer secret. |

Everything else (parsing, validation against the contract, queueing, posting to the API with idempotency, retry rules) is complete and tested against the fixtures.

## How it works

```
POST /run/cardiff-dogs-home?mode=fixture
  -> FixtureFetcher (or LiveFetcher, gated)        src/fetch/
  -> adapter.discover(listing) + adapter.parse(...)  src/adapters/cardiff-dogs-home/
  -> rescueSnapshotSchema.parse(...)                 @dogadopt/contracts (the OpenAPI body schema)
  -> SnapshotCaptured CloudEvent                     finder.snapshot.captured.v1
  -> Queue dogadopt-finder-snapshots
  -> queue consumer                                   src/consumer.ts
  -> POST /v1/ingest/rescues/{rescueId}/snapshots     Idempotency-Key = envelope id, bearer = FINDER_SERVICE_TOKEN
```

The consumer acks on 2xx and on 400/404/409 (a retry cannot change those), and retries on 401/403 (the token can be corrected), 429, 5xx and network errors. A snapshot that runs out of retries moves to a [dead-letter queue](#undelivered-snapshots). The API answers 503 while an earlier attempt at the same snapshot is still running, so that retry is kept until the snapshot is stored. The API lets a retry take over an attempt that died after two minutes, so the retries in `wrangler.jsonc` (five, a minute apart) must keep outlasting that. An adapter that throws sends an `AdapterFailed` event on `finder.adapter.failed.v1` instead, which the consumer logs.

Only factual, non-copyrightable data is captured: name, age category, size, gender, breed words, compatibility flags, and a *link* to the rescue's own image. Descriptions are never read. Anything a page does not state is `null`.

## Undelivered snapshots

After five retries, about five minutes, a snapshot moves to the queue `dogadopt-finder-snapshots-dlq` instead of being deleted. Nothing reads that queue, so snapshots wait there until they expire: after 14 days with the setting under [Deploying](#deploying), and after 24 hours on the Workers Free plan.

To send them again, fix the cause (for a wrong token, `wrangler secret put FINDER_SERVICE_TOKEN`), then:

```sh
task dead-letters:replay   # attaches this worker to the dead-letter queue, which posts each snapshot again
task dead-letters:stop     # once the queue is empty
```

Sending again is safe. Each snapshot keeps its Idempotency-Key, and the API ignores one that is older than what it already has. While the replay is attached, a snapshot that still fails goes back to the main queue rather than being lost, so it keeps cycling until the cause is fixed or the replay is stopped.

## Running locally

```sh
pnpm install
cp .dev.vars.example .dev.vars      # set FINDER_RUN_TOKEN and FINDER_SERVICE_TOKEN; it also allows fixture runs
pnpm dev                            # wrangler dev on http://localhost:8787 (the API's dev port is also 8787; change one)
```

```sh
curl http://localhost:8787/adapters
curl -X POST -H "Authorization: Bearer $FINDER_RUN_TOKEN" \
  "http://localhost:8787/run/cardiff-dogs-home?mode=fixture"
# {"ok":true,"eventId":"...","adapter":"cardiff-dogs-home","rescueId":"...","mode":"fixture","dogCount":3}
```

With `wrangler dev` the queue is simulated locally, so the consumer runs a few seconds later and posts to `API_BASE_URL` (set in `wrangler.jsonc` vars; point it at a local dog-adopt-api, which must have `ALLOW_FIXTURE_SNAPSHOTS=true` in its own `.dev.vars`).

```sh
pnpm check     # fixtures:check, lint, typecheck, test, wrangler deploy --dry-run
pnpm test
```

## Adding an adapter

1. Create `src/adapters/<rescue-slug>/` with an `index.ts` exporting an `Adapter` (see `src/adapters/types.ts`): `name`, `adapterVersion`, `rescueId` (must exist in `@dogadopt/contracts/seed/rescues.json`), `listingUrl`, `discover(listingHtml)`, `parse(listingHtml, pageHtmlByUrl, options)` and `fixtures` keyed by absolute URL.
2. Put the saved HTML under `fixtures/*.html` and run `pnpm fixtures:build` (it generates `fixtures.generated.ts`, which is committed; CI checks it is current).
3. Add it to `src/adapters/registry.ts`.
4. Write one test that parses the fixtures and asserts the snapshot passes `rescueSnapshotSchema` with the dogs you expect. That is the only test an adapter needs.

## Enabling live fetching later

Do these in order, one rescue at a time, and only after the decision to scrape that site has been taken (check its terms and robots.txt first):

1. Save real copies of the listing page and a few dog pages, replace the synthetic fixtures under `src/adapters/<adapter>/fixtures/`, run `pnpm fixtures:build`, and fix the parsing rules until the adapter test passes on real pages. Bump `adapterVersion`.
2. Add the adapter's name to the Worker var `FINDER_LIVE_FETCH`, a comma-separated list (in `wrangler.jsonc` `vars` or the dashboard). Only the adapters it names may fetch; the schedule skips every other one.
3. Run it by hand once: `POST /run/<adapter>?mode=live`. The live fetcher identifies itself as `DogAdoptFinder/1.0 (+https://github.com/dataGriff/dog-adopt-finder)` and waits at least one second between requests to the same host. Check the API's `SnapshotResult` counts.
4. Only then add a schedule in `wrangler.jsonc`, e.g. `"triggers": { "crons": ["0 8 * * *"] }`, and deploy.

To switch it off again, unset `FINDER_LIVE_FETCH` or empty the crons; both take effect on the next deploy.

## Deploying

`deploy.yml` deploys on push to `main` only when the `CLOUDFLARE_API_TOKEN` secret exists. Before the first deploy create the queues and set the secrets:

```sh
wrangler queues create dogadopt-finder-snapshots
wrangler queues create dogadopt-finder-snapshots-dlq
wrangler queues update dogadopt-finder-snapshots-dlq --message-retention-period-secs 1209600   # 14 days; needs Workers Paid
wrangler secret put FINDER_RUN_TOKEN
wrangler secret put FINDER_SERVICE_TOKEN   # the token the Dogs API was configured with
```

and set `API_BASE_URL` for production in `wrangler.jsonc`.

## Contracts pin

`@dogadopt/contracts` is installed from git pinned to a commit of [dog-adopt-spec](https://github.com/dataGriff/dog-adopt-spec) (currently `1dcdee5014e2960cfab6090af597f2f8a66fbc91`), so an install without the lockfile still resolves to exactly what was tested. The lockfile resolves it to the GitHub tarball of that commit (`codeload.github.com/.../tar.gz/<sha>`), so installing needs neither git nor a token while dog-adopt-spec stays public. Move the pin with `pnpm add github:dataGriff/dog-adopt-spec#<new sha>` rather than editing `package.json` or `pnpm-lock.yaml` by hand, so the lockfile is regenerated with it.

To take a newer contract: move the pin as above, then `pnpm typecheck && pnpm test`. On a release, pin a tag instead.
