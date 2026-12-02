/** WebAuthn byte helpers and the security-key unlock for the mailbox second factor (browser only). */
import { secondFactor } from "@/lib/mail/api";

export function bytesOf(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function textOf(bytes: ArrayBuffer): string {
  let binary = "";
  const view = new Uint8Array(bytes);
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/**
 * Pass the mailbox's second factor with a security key on this device (the locked screen's other way
 * in, beside a code). Resolves once the server has checked the key.
 */
export async function unlockWithSecurityKey(): Promise<void> {
  const options = (await secondFactor({ data: { action: "webauthn-assert-options" } })) as {
    challenge: string;
    rpId: string;
    credentialIds: string[];
  };
  const got = await navigator.credentials.get({
    publicKey: {
      challenge: bytesOf(options.challenge),
      rpId: options.rpId,
      allowCredentials: options.credentialIds.map((id) => ({ type: "public-key" as const, id: bytesOf(id) })),
      timeout: 60_000,
      userVerification: "preferred",
    },
  });
  if (!got || got.type !== "public-key") throw new Error("No security key answered.");
  const credential = got as PublicKeyCredential;
  const assertion = credential.response as AuthenticatorAssertionResponse;
  await secondFactor({
    data: {
      action: "webauthn-assert",
      id: credential.id,
      clientDataJSON: textOf(assertion.clientDataJSON),
      authenticatorData: textOf(assertion.authenticatorData),
      signature: textOf(assertion.signature),
    },
  });
}
