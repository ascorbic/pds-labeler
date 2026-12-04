// Generate a secp256k1 label signing key.
//   pnpm keygen
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { toBase16 } from "@atcute/multibase";
import { didKeyFromPrivateKey } from "../src/labels/sign.ts";

const privateKey = toBase16(secp256k1.utils.randomSecretKey());

console.log(`Private key (store as the LABELER_SIGNING_KEY secret, and keep it safe):

  ${privateKey}

Public key for the DID document's #atproto_label verification method:

  ${didKeyFromPrivateKey(privateKey)}

Next, set it as a Worker secret (dashboard, or):
  pnpm exec cf workers secrets update LABELER_SIGNING_KEY --worker pds-labeler --text <key>
then add it to the labeller's DID document:
  pnpm setup-identity request`);
