import { describe, expect, it } from "vite-plus/test";
import {
	hostFromEndpoint,
	parseStreamMessage,
	pdsHostFromDidDocument,
} from "../src/identity/plc.ts";

const op = (operation: unknown, extra: Record<string, unknown> = {}) =>
	JSON.stringify({
		seq: 42,
		type: "sequenced_op",
		did: "did:plc:abc",
		operation,
		cid: "bafy",
		createdAt: "2026-12-04T00:00:00Z",
		...extra,
	});

describe("parseStreamMessage", () => {
	it("reads the PDS host from plc_operation", () => {
		const msg = op({
			type: "plc_operation",
			services: {
				atproto_pds: { type: "AtprotoPersonalDataServer", endpoint: "https://PDS.Example.com/" },
			},
		});
		expect(parseStreamMessage(msg)).toEqual({
			seq: 42,
			did: "did:plc:abc",
			host: "pds.example.com",
		});
	});

	it("reads legacy create operations", () => {
		expect(parseStreamMessage(op({ type: "create", service: "https://bsky.social" }))?.host).toBe(
			"bsky.social",
		);
	});

	it("treats tombstones and missing or non-https endpoints as no host", () => {
		expect(parseStreamMessage(op({ type: "plc_tombstone" }))?.host).toBeNull();
		expect(parseStreamMessage(op({ type: "plc_operation", services: {} }))?.host).toBeNull();
		expect(
			parseStreamMessage(
				op({
					type: "plc_operation",
					services: {
						atproto_pds: { type: "AtprotoPersonalDataServer", endpoint: "http://10.0.0.1:8025" },
					},
				}),
			)?.host,
		).toBeNull();
	});

	it("skips nullified ops, other message types and junk", () => {
		expect(parseStreamMessage(op({ type: "plc_tombstone" }, { nullified: true }))).toBeNull();
		expect(parseStreamMessage(JSON.stringify({ type: "info", seq: 1 }))).toBeNull();
		expect(parseStreamMessage("not json")).toBeNull();
		expect(parseStreamMessage(op({ type: "mystery" }))).toBeNull();
	});
});

describe("DID documents", () => {
	it("finds the #atproto_pds service", () => {
		const doc = {
			id: "did:plc:abc",
			service: [
				{
					id: "#atproto_labeler",
					type: "AtprotoLabeler",
					serviceEndpoint: "https://labeler.example.com",
				},
				{
					id: "did:plc:abc#atproto_pds",
					type: "AtprotoPersonalDataServer",
					serviceEndpoint: "https://pds.example.com",
				},
			],
		};
		expect(pdsHostFromDidDocument(doc)).toBe("pds.example.com");
		expect(pdsHostFromDidDocument({ service: [] })).toBeNull();
		expect(pdsHostFromDidDocument(null)).toBeNull();
	});

	it("only accepts https endpoints", () => {
		expect(hostFromEndpoint("https://a.example.com:443/x")).toBe("a.example.com");
		expect(hostFromEndpoint("http://a.example.com")).toBeNull();
		expect(hostFromEndpoint(42)).toBeNull();
	});
});
