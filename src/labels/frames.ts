import { encode } from "@atcute/cbor";
import type { SignedLabel } from "./sign.ts";

/**
 * Event stream frames for `com.atproto.label.subscribeLabels`: a DAG-CBOR
 * header followed by a DAG-CBOR body, in one binary WebSocket message.
 */
function frame(header: Record<string, unknown>, body: Record<string, unknown>): Uint8Array {
	const h = encode(header);
	const b = encode(body);
	const out = new Uint8Array(h.byteLength + b.byteLength);
	out.set(h, 0);
	out.set(b, h.byteLength);
	return out;
}

export function labelsFrame(seq: number, labels: SignedLabel[]): Uint8Array {
	return frame({ op: 1, t: "#labels" }, { seq, labels });
}

export function errorFrame(error: string, message?: string): Uint8Array {
	return frame({ op: -1 }, { error, message });
}
