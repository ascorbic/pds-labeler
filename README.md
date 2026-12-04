# pds-labeler

An [atproto labeller](https://atproto.com/specs/label) that labels accounts by the PDS software their host runs: `pds-tranquil`, `pds-cirrus`, `pds-rsky`, `pds-knot`, `bridged` and so on.

Accounts on Bluesky's own PDS hosts, on the reference PDS, or on software that can't be identified get no label. Labels are informational badges. They reflect what each server reports about itself, so they're best-effort.

Runs on Cloudflare Workers with two Durable Objects.

## How it works

```
Cron (daily) → relay listHosts → Queue (1 msg/host) → Fingerprinter ──verdicts──▶ LabelerDO ──▶ subscribeLabels / queryLabels
                                                                                     ▲
plc.directory/export/stream ──▶ IdentityDO (members, outbox) ──────── applyMoves ────┘
```

- **Fingerprinter** (queue consumer, [src/classifier](src/classifier)). Probes each non-Bluesky host serially and stops at the first match: hostname rules → `/xrpc/_health` (`x-powered-by: Express` means reference; otherwise the software name in `version`) → `describeServer` keys → the banner on `/`. On the December 2026 survey of ~2,900 hosts, 92% were settled by the first request. Test fixtures in [test/fixtures/hosts.json](test/fixtures/hosts.json) are real responses from that survey.
- **IdentityDO** ([src/identity-do.ts](src/identity-do.ts)). Owns _where accounts are_. It tails `plc.directory/export/stream` over an outbound WebSocket (resuming from its stored `seq`), and tracks every DID on a non-Bluesky host. New hosts are bootstrapped with `listRepos`, and each claimed DID is checked against its DID document. Changes reach LabelerDO through a transactional outbox, so delivery is at-least-once. The outbound socket keeps this object awake.
- **LabelerDO** ([src/labeler-do.ts](src/labeler-do.ts)). Owns _what has been said about accounts_: host verdicts, each account's current label, and the signed, sequenced label log. A host's label only changes after two matching verdicts in a row. Unreachable hosts keep their label for 14 days. Relabelling runs in chunks on alarms. It serves `subscribeLabels` over hibernating WebSockets.

The label vocabulary is a fixed allowlist in [src/classifier/vocabulary.ts](src/classifier/vocabulary.ts). Values are never minted from probe data. Software that names itself but isn't on the list gets `pds-other`.

## Routes

| Route                                                        |                                                                        |
| ------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `GET /xrpc/com.atproto.label.subscribeLabels`                | Label stream (`?cursor=` to replay)                                    |
| `GET /xrpc/com.atproto.label.queryLabels`                    | Current labels for `uriPatterns` (trailing `*` for prefix)             |
| `GET /hosts.json`                                            | Every host seen, with its verdict, evidence and labelled-account count |
| `POST /admin/{sweep,start,stop,stats,classify,sync,reissue}` | Operator routes, `Authorization: Bearer $ADMIN_TOKEN`                  |

`POST /admin/classify?host=…` runs the classifier against one host and returns the verdict. Add `&apply=1` to record it.

`POST /admin/reissue?host=…` re-emits the current labels of a host's accounts with new seqs, for subscribers that missed them. It handles 1,000 accounts per call; pass the returned `next` as `&after=` to continue. `/admin/stats` lists connected `subscribeLabels` clients with their user agent and cursor.

## Setup

1. **Create the labeller account.** Use a dedicated account on any PDS. Set `LABELER_DID` in [cloudflare.config.ts](cloudflare.config.ts).
2. **Generate a signing key:** `pnpm keygen`. Store the private key as the `LABELER_SIGNING_KEY` secret on the Worker, and set an `ADMIN_TOKEN` secret too.
3. **Deploy.** Connect the repo to [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) (build command empty, deploy command `pnpm run deploy`), or run `pnpm run deploy` locally. If the deploy doesn't create the `pds-labeler-fingerprint` queue for you, create it with `cf queues create`.
4. **Add the key and endpoint to the DID document.** This uses the PDS's PLC signing flow, which emails a confirmation token. `setup-identity` and `publish-service` also read these variables from a `.env` file in the repo root:
   ```sh
   export LABELER_DID=did:plc:… LABELER_PASSWORD=<app password>
   pnpm setup-identity request
   LABELER_SIGNING_KEY=… LABELER_ENDPOINT=https://<worker host> pnpm setup-identity submit <token>
   ```
5. **Publish the label definitions:** `pnpm publish-service`. Re-run this whenever [vocabulary.ts](src/classifier/vocabulary.ts) changes.
6. **Start it:**
   ```sh
   curl -X POST -H "authorization: Bearer $ADMIN_TOKEN" https://<worker host>/admin/start   # PLC stream
   curl -X POST -H "authorization: Bearer $ADMIN_TOKEN" https://<worker host>/admin/sweep   # first host sweep
   ```
   After that, the crons take over: a daily sweep, weekly `listRepos` reconciliation of labelled hosts, and an hourly check that the PLC consumer is running.

## Development

```sh
pnpm test     # classifier, signing and Durable Object tests in workerd
pnpm check    # format, lint, type check
pnpm dev      # local dev server
```

Built from [ascorbic/worker-template](https://github.com/ascorbic/worker-template): Vite+, `cf` and `cloudflare.config.ts`, with no Wrangler.

## Limitations

- **Self-reported software.** A server can claim any name in `_health`. That's acceptable for informational badges, but don't use these labels for anything that matters.
- **`did:web` accounts** are only picked up through `listRepos` syncs, not the PLC stream.
- **Initial backfill** comes from `listRepos` on labelled hosts. The PLC stream starts from "now" on first run; it isn't replayed from genesis.
