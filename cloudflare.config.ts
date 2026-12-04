import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "pds-labeler",
		entrypoint,
		compatibilityDate: "2026-12-01",
		compatibilityFlags: ["nodejs_compat"],
		domains: ["pds-labeler.cirrus.earth"],
		triggers: [
			// Daily host sweep: listHosts → fingerprint queue.
			triggers.scheduled({ schedule: "17 4 * * *" }),
			// Weekly membership reconciliation via listRepos.
			triggers.scheduled({ schedule: "43 5 * * 1" }),
			// Hourly check that the PLC stream consumer is running.
			triggers.scheduled({ schedule: "7 * * * *" }),
			triggers.queue({
				name: "pds-labeler-fingerprint",
				// Up to three probes per host, so a batch of 10 stays well
				// inside the Free plan's 50-subrequest limit.
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 2,
			}),
		],
		env: {
			FINGERPRINT_QUEUE: bindings.queue<{ host: string }>({
				name: "pds-labeler-fingerprint",
			}),
			// The labeller account's DID. Labels are issued with this as `src`.
			LABELER_DID: bindings.text("did:plc:xpe6zm4wmse4work4mkkzze5"),
			// Relay used for the host list.
			RELAY_URL: bindings.text("https://relay1.us-east.bsky.network"),
			PLC_URL: bindings.text("https://plc.directory"),
			// Hex-encoded secp256k1 private key. Generate with `pnpm keygen`.
			LABELER_SIGNING_KEY: bindings.secret(),
			// Bearer token for /admin/* routes.
			ADMIN_TOKEN: bindings.secret(),
		},
		exports: {
			LabelerDO: exports.durableObject({ storage: "sqlite" }),
			IdentityDO: exports.durableObject({ storage: "sqlite" }),
		},
		observability: {
			enabled: true,
		},
	},
});
