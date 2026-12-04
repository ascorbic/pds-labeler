import { BytesWrapper, encode } from "@atcute/cbor";
import { fromBase16, toBase58Btc } from "@atcute/multibase";
import { secp256k1 } from "@noble/curves/secp256k1.js";

/** A label before signing, as defined by `com.atproto.label.defs#label`. */
export interface UnsignedLabel {
	ver: 1;
	src: string;
	uri: string;
	val: string;
	/** Only present (and true) for negations. */
	neg?: true;
	cts: string;
}

export interface SignedLabel extends UnsignedLabel {
	sig: BytesWrapper;
}

export interface Signer {
	did: string;
	sign(label: UnsignedLabel): SignedLabel;
}

export function parsePrivateKey(hex: string): Uint8Array {
	const clean = hex.trim().toLowerCase().replace(/^0x/, "");
	if (!/^[0-9a-f]{64}$/.test(clean)) {
		throw new Error("LABELER_SIGNING_KEY must be a 32-byte hex-encoded secp256k1 private key");
	}
	return fromBase16(clean);
}

/**
 * Sign a label: DAG-CBOR encode it without `sig`, then a low-S secp256k1
 * ECDSA signature over its SHA-256 hash, in compact 64-byte form.
 */
export function createSigner(did: string, privateKeyHex: string): Signer {
	const key = parsePrivateKey(privateKeyHex);
	return {
		did,
		sign(label) {
			const bytes = encode(label);
			// noble hashes with SHA-256 (prehash) and enforces low-S by default.
			const sig = secp256k1.sign(bytes, key);
			return { ...label, sig: new BytesWrapper(sig) };
		},
	};
}

export function verifyLabel(label: SignedLabel, publicKey: Uint8Array): boolean {
	const { sig, ...unsigned } = label;
	return secp256k1.verify(sig.buf, encode(unsigned), publicKey);
}

/** `did:key` for a secp256k1 public key, as used in the labeller's DID document. */
export function didKeyFromPrivateKey(privateKeyHex: string): string {
	const pub = secp256k1.getPublicKey(parsePrivateKey(privateKeyHex), true);
	// multicodec secp256k1-pub (0xe7) as varint: 0xe7 0x01
	const prefixed = new Uint8Array(2 + pub.length);
	prefixed.set([0xe7, 0x01]);
	prefixed.set(pub, 2);
	return `did:key:z${toBase58Btc(prefixed)}`;
}

export function publicKeyFromPrivateKey(privateKeyHex: string): Uint8Array {
	return secp256k1.getPublicKey(parsePrivateKey(privateKeyHex), true);
}
