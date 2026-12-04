import { decodeFirst } from "@atcute/cbor";
import { describe, expect, it } from "vite-plus/test";
import { errorFrame, labelsFrame } from "../src/labels/frames.ts";
import {
	createSigner,
	didKeyFromPrivateKey,
	publicKeyFromPrivateKey,
	verifyLabel,
} from "../src/labels/sign.ts";

// Throwaway key used only in tests.
const KEY = "1f1e8a7e5b0b4d6c2a3e9f8d7c6b5a4938271605f4e3d2c1b0a9988776655443";

describe("label signing", () => {
	it("produces signatures that verify against the public key", () => {
		const signer = createSigner("did:plc:test", KEY);
		const label = signer.sign({
			ver: 1,
			src: "did:plc:test",
			uri: "did:plc:subject",
			val: "pds-cirrus",
			cts: "2026-12-04T00:00:00.000Z",
		});
		expect(label.sig.buf.byteLength).toBe(64);
		expect(verifyLabel(label, publicKeyFromPrivateKey(KEY))).toBe(true);
		expect(verifyLabel({ ...label, val: "pds-rsky" }, publicKeyFromPrivateKey(KEY))).toBe(false);
	});

	it("serialises sig as $bytes in JSON", () => {
		const signer = createSigner("did:plc:test", KEY);
		const label = signer.sign({
			ver: 1,
			src: "did:plc:test",
			uri: "did:plc:x",
			val: "pds-knot",
			cts: "2026-12-04T00:00:00.000Z",
		});
		const json = JSON.parse(JSON.stringify(label));
		expect(typeof json.sig.$bytes).toBe("string");
		expect(json.neg).toBeUndefined();
	});

	it("rejects malformed keys", () => {
		expect(() => createSigner("did:plc:test", "nope")).toThrow();
	});

	it("derives a secp256k1 did:key", () => {
		expect(didKeyFromPrivateKey(KEY)).toMatch(/^did:key:zQ3s/);
	});
});

describe("event stream frames", () => {
	it("encodes header and body as consecutive CBOR values", () => {
		const signer = createSigner("did:plc:test", KEY);
		const label = signer.sign({
			ver: 1,
			src: "did:plc:test",
			uri: "did:plc:x",
			val: "pds-knot",
			neg: true,
			cts: "2026-12-04T00:00:00.000Z",
		});
		const [header, rest] = decodeFirst(labelsFrame(7, [label]));
		expect(header).toEqual({ op: 1, t: "#labels" });
		const [body] = decodeFirst(rest);
		expect(body).toMatchObject({
			seq: 7,
			labels: [{ val: "pds-knot", neg: true, uri: "did:plc:x" }],
		});
	});

	it("encodes error frames", () => {
		const [header, rest] = decodeFirst(errorFrame("FutureCursor", "too far"));
		expect(header).toEqual({ op: -1 });
		expect(decodeFirst(rest)[0]).toEqual({ error: "FutureCursor", message: "too far" });
	});
});
