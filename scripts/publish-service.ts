// Publish (or update) the app.bsky.labeler.service record with the label
// definitions from src/classifier/vocabulary.ts.
//   LABELER_DID=... LABELER_PASSWORD=... pnpm publish-service
import { LABELS } from "../src/classifier/vocabulary.ts";
import { login, requireEnv, xrpc } from "./lib.ts";

const did = requireEnv("LABELER_DID");
const session = await login(did, requireEnv("LABELER_PASSWORD"));

const definitions = Object.values(LABELS).map((label) => ({
	identifier: label.value,
	// Informational badge: no blurring, shown by default to subscribers.
	severity: "inform",
	blurs: "none",
	defaultSetting: "warn",
	adultOnly: false,
	locales: [{ lang: "en", name: label.name, description: label.description }],
}));

await xrpc(session, "com.atproto.repo.putRecord", {
	repo: did,
	collection: "app.bsky.labeler.service",
	rkey: "self",
	record: {
		$type: "app.bsky.labeler.service",
		policies: {
			labelValues: definitions.map((d) => d.identifier),
			labelValueDefinitions: definitions,
		},
		subjectTypes: ["account"],
		createdAt: new Date().toISOString(),
	},
});
console.log(`Published ${definitions.length} label definitions for ${did}.`);
