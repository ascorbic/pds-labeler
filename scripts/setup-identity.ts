// Add the labeller's signing key and service endpoint to its DID document.
//
// Uses the PDS's PLC signing flow, which needs a token emailed to the account:
//   LABELER_DID=... LABELER_PASSWORD=... pnpm setup-identity request
//   LABELER_DID=... LABELER_PASSWORD=... LABELER_SIGNING_KEY=... LABELER_ENDPOINT=https://... \
//     pnpm setup-identity submit <token-from-email>
import { didKeyFromPrivateKey } from "../src/labels/sign.ts";
import { PLC_URL, login, requireEnv, xrpc } from "./lib.ts";

interface PlcData {
	rotationKeys: string[];
	verificationMethods: Record<string, string>;
	alsoKnownAs: string[];
	services: Record<string, { type: string; endpoint: string }>;
}

const [command, token] = process.argv.slice(2);
const did = requireEnv("LABELER_DID");
if (!did.startsWith("did:plc:")) {
	console.error("This script only handles did:plc labeller accounts.");
	process.exit(1);
}
const session = await login(did, requireEnv("LABELER_PASSWORD"));

if (command === "request") {
	await xrpc(session, "com.atproto.identity.requestPlcOperationSignature", {});
	console.log(
		"A confirmation token has been emailed to the labeller account. Run `submit <token>` next.",
	);
} else if (command === "submit" && token) {
	const signingKey = didKeyFromPrivateKey(requireEnv("LABELER_SIGNING_KEY"));
	const endpoint = new URL(requireEnv("LABELER_ENDPOINT")).origin;

	const res = await fetch(`${PLC_URL}/${did}/data`);
	if (!res.ok) throw new Error(`Couldn't read current PLC data: ${res.status}`);
	const current = (await res.json()) as PlcData;

	const update = {
		token,
		rotationKeys: current.rotationKeys,
		alsoKnownAs: current.alsoKnownAs,
		verificationMethods: { ...current.verificationMethods, atproto_label: signingKey },
		services: { ...current.services, atproto_labeler: { type: "AtprotoLabeler", endpoint } },
	};
	console.log("Updating DID document with:", {
		atproto_label: signingKey,
		atproto_labeler: update.services.atproto_labeler,
	});
	const { operation } = await xrpc<{ operation: unknown }>(
		session,
		"com.atproto.identity.signPlcOperation",
		update,
	);
	await xrpc(session, "com.atproto.identity.submitPlcOperation", { operation });
	console.log(`Done. Check ${PLC_URL}/${did}`);
} else {
	console.error("Usage: pnpm setup-identity request | submit <token>");
	process.exit(1);
}
