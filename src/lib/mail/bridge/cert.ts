/**
 * The local bridge's own TLS certificate for STARTTLS: made once per install with the system's OpenSSL, then
 * reused, so the mail client only has to trust it once.
 *
 * Runs on the user's computer under plain Node (type stripping), so: no imports from the server side.
 */
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * A server certificate for this computer only: not a certificate authority, so trusting it cannot make any
 * other site trusted. 825 days is the longest Apple's clients accept. A config file rather than `-addext`, so
 * OpenSSL and LibreSSL give the same certificate.
 */
const CONFIG = `[req]
distinguished_name = dn
prompt = no
x509_extensions = ext
[dn]
CN = localhost
[ext]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost,IP:127.0.0.1,IP:::1
`;

export type BridgeCertificate = {
  certFile: string;
  keyFile: string;
  /** Made by this call, so the mail client does not trust it yet. */
  created: boolean;
  /** SHA-256 fingerprint, as mail clients show it. */
  fingerprint: string;
  expires: Date;
};

/**
 * The certificate and key in `dir`, made first when neither file is there. Existing files are never
 * overwritten; one without the other is refused.
 */
export function bridgeCertificate(dir: string, openssl = "openssl"): BridgeCertificate {
  const certFile = path.resolve(dir, "bridge-cert.pem");
  const keyFile = path.resolve(dir, "bridge-key.pem");
  const have = [certFile, keyFile].filter((file) => existsSync(file)).length;
  if (have === 1) throw new Error(`${dir} holds only one of bridge-cert.pem and bridge-key.pem. Move it away to make a new pair.`);
  if (have === 0) make(certFile, keyFile, openssl);
  const certificate = new X509Certificate(readFileSync(certFile));
  return { certFile, keyFile, created: have === 0, fingerprint: certificate.fingerprint256, expires: new Date(certificate.validTo) };
}

function make(certFile: string, keyFile: string, openssl: string): void {
  const dir = path.dirname(certFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // OpenSSL writes into a directory only this user can enter; the key is then stored readable by them alone.
  const work = mkdtempSync(path.join(dir, ".new-"));
  try {
    writeFileSync(path.join(work, "req.cnf"), CONFIG);
    try {
      const args = "req -x509 -newkey rsa:2048 -sha256 -nodes -days 825 -config req.cnf -keyout key.pem -out cert.pem";
      execFileSync(openssl, args.split(" "), { cwd: work, stdio: "ignore", timeout: 60_000, windowsHide: true });
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      throw new Error(missing ? "OpenSSL was not found, so no certificate could be made." : "OpenSSL could not make a certificate.");
    }
    writeFileSync(keyFile, readFileSync(path.join(work, "key.pem")), { flag: "wx", mode: 0o600 });
    writeFileSync(certFile, readFileSync(path.join(work, "cert.pem")), { flag: "wx", mode: 0o644 });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
