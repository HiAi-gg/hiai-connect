import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { HttpError } from "../errors.js";

export type Envelope = {
  keyVersion: number;
  iv: string;
  ciphertext: string;
  wrappedDek: string;
  wrapIv: string;
  algorithm: "aes-256-gcm";
};

export type Binding = {
  keyVersion: number;
  projectId: string;
  connectionId: string;
  purpose: string;
};

function associatedData(binding: Binding): Buffer {
  return Buffer.from(
    `${binding.keyVersion}|${binding.projectId}|${binding.connectionId}|${binding.purpose}`,
    "utf8",
  );
}

function sealAes(key: Buffer, plaintext: Buffer, aad: Buffer): { iv: string; packed: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString("base64"),
    packed: Buffer.concat([ciphertext, tag]).toString("base64"),
  };
}

function openAes(key: Buffer, ivText: string, packedText: string, aad: Buffer): Buffer {
  const iv = Buffer.from(ivText, "base64");
  const packed = Buffer.from(packedText, "base64");
  if (iv.length !== 12 || packed.length < 17) {
    throw new HttpError(409, "ciphertext_invalid");
  }
  const ciphertext = packed.subarray(0, packed.length - 16);
  const tag = packed.subarray(packed.length - 16);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new HttpError(409, "ciphertext_invalid");
  }
}

export function sealString(plaintext: string, kek: Buffer, binding: Binding): Envelope {
  if (kek.length !== 32) throw new HttpError(500, "invalid_kek");
  const aad = associatedData(binding);
  const dek = randomBytes(32);
  const payload = sealAes(dek, Buffer.from(plaintext, "utf8"), aad);
  const wrapped = sealAes(kek, dek, aad);
  return {
    keyVersion: binding.keyVersion,
    iv: payload.iv,
    ciphertext: payload.packed,
    wrappedDek: wrapped.packed,
    wrapIv: wrapped.iv,
    algorithm: "aes-256-gcm",
  };
}

export function openString(envelope: Envelope, kek: Buffer, binding: Binding): string {
  if (kek.length !== 32) throw new HttpError(409, "ciphertext_invalid");
  if (envelope.keyVersion !== binding.keyVersion) throw new HttpError(409, "ciphertext_invalid");
  if (envelope.algorithm !== "aes-256-gcm") throw new HttpError(409, "ciphertext_invalid");
  const aad = associatedData(binding);
  const dek = openAes(kek, envelope.wrapIv, envelope.wrappedDek, aad);
  if (dek.length !== 32) throw new HttpError(409, "ciphertext_invalid");
  return openAes(dek, envelope.iv, envelope.ciphertext, aad).toString("utf8");
}

export function rewrapString(
  envelope: Envelope,
  oldKek: Buffer,
  oldBinding: Binding,
  newKek: Buffer,
  newBinding: Binding,
): Envelope {
  const plaintext = openString(envelope, oldKek, oldBinding);
  return sealString(plaintext, newKek, newBinding);
}
