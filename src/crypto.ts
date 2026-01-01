import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { readJson, writeJson } from "./storage";
import { fromBase64Url, randomId, stableStringify, toBase64Url } from "./utils";

export type IdentityRecord = {
  nodeId: string;
  publicKey: string;
  privateKey: string;
};

export type Identity = {
  nodeId: string;
  publicKey: KeyObject;
  privateKey: KeyObject;
  publicKeyDer: string;
};

export type EcdhKeyPair = {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey;
};

export async function loadOrCreateIdentity(path: string): Promise<Identity> {
  const existing = await readJson<IdentityRecord>(path);
  if (existing?.publicKey && existing.privateKey) {
    const publicKey = createPublicKey({
      key: Buffer.from(fromBase64Url(existing.publicKey)),
      format: "der",
      type: "spki",
    });
    const privateKey = createPrivateKey({
      key: Buffer.from(fromBase64Url(existing.privateKey)),
      format: "der",
      type: "pkcs8",
    });
    return {
      nodeId: existing.nodeId,
      publicKey,
      privateKey,
      publicKeyDer: existing.publicKey,
    };
  }

  const keyPair = generateKeyPairSync("ed25519");
  const publicDer = keyPair.publicKey.export({ format: "der", type: "spki" });
  const privateDer = keyPair.privateKey.export({
    format: "der",
    type: "pkcs8",
  });
  const publicKey = toBase64Url(publicDer);
  const privateKey = toBase64Url(privateDer);
  const nodeId = await hashPublicKey(publicKey);
  await writeJson(path, { nodeId, publicKey, privateKey });

  return {
    nodeId,
    publicKey: keyPair.publicKey,
    privateKey: keyPair.privateKey,
    publicKeyDer: publicKey,
  };
}

export async function hashPublicKey(publicKeyDer: string): Promise<string> {
  const data = fromBase64Url(publicKeyDer);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return toBase64Url(digest);
}

export async function signPayload(
  identity: Identity,
  payload: unknown
): Promise<string> {
  const payloadString = stableStringify(payload);
  const data = new TextEncoder().encode(payloadString);
  const signature = sign(null, Buffer.from(data), identity.privateKey);
  return toBase64Url(signature);
}

export async function verifyPayload(
  publicKeyDer: string,
  payload: unknown,
  signature: string
): Promise<boolean> {
  const payloadString = stableStringify(payload);
  const data = new TextEncoder().encode(payloadString);
  const publicKey = createPublicKey({
    key: Buffer.from(fromBase64Url(publicKeyDer)),
    format: "der",
    type: "spki",
  });
  return verify(null, Buffer.from(data), publicKey, fromBase64Url(signature));
}

export async function generateEcdhKeyPair(): Promise<EcdhKeyPair> {
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveKey"]
  );
  const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  return {
    publicKey: keyPair.publicKey,
    privateKey: keyPair.privateKey,
    publicJwk,
  };
}

export async function deriveSessionKey(
  privateKey: CryptoKey,
  peerPublicJwk: JsonWebKey
): Promise<CryptoKey> {
  const peerPublicKey = await crypto.subtle.importKey(
    "jwk",
    peerPublicJwk,
    { name: "ECDH", namedCurve: "P-256" },
    true,
    []
  );
  return crypto.subtle.deriveKey(
    { name: "ECDH", public: peerPublicKey },
    privateKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export type EncryptedPayload = {
  iv: string;
  data: string;
};

export async function encryptJson(
  key: CryptoKey,
  payload: unknown,
  aad?: string
): Promise<EncryptedPayload> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const data = new TextEncoder().encode(JSON.stringify(payload));
  const additionalData = aad ? new TextEncoder().encode(aad) : undefined;
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData },
    key,
    data
  );
  return { iv: toBase64Url(iv), data: toBase64Url(encrypted) };
}

export async function decryptJson<T>(
  key: CryptoKey,
  encrypted: EncryptedPayload,
  aad?: string
): Promise<T> {
  const iv = fromBase64Url(encrypted.iv);
  const data = fromBase64Url(encrypted.data);
  const additionalData = aad ? new TextEncoder().encode(aad) : undefined;
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData },
    key,
    data
  );
  return JSON.parse(new TextDecoder().decode(decrypted)) as T;
}

export function buildNonce(): string {
  return randomId(12);
}
