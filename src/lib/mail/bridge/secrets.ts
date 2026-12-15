/**
 * The local bridge's two secrets: its password and the app token. Each comes from the variable itself or, so
 * that it can stay in the operating system's keychain, from a command named in `<name>_COMMAND`.
 *
 * Runs on the user's computer under plain Node (type stripping), so: no imports from the server side.
 */
import { execSync } from "node:child_process";

/** Long enough for the user to unlock a keychain when asked. */
const COMMAND_TIMEOUT_MS = 60_000;

/**
 * The secret called `name`, or "" when neither variable is set. The command is the user's own setting and runs
 * in the system shell; the first line it prints is the secret. Errors name the variable only: neither the
 * command nor anything it printed is repeated.
 */
export function bridgeSecret(env: Record<string, string | undefined>, name: string, timeoutMs = COMMAND_TIMEOUT_MS): string {
  const value = env[name] || "";
  const command = env[`${name}_COMMAND`]?.trim();
  if (!command) return value;
  if (value) throw new Error(`Set ${name} or ${name}_COMMAND, not both.`);
  let output: string;
  try {
    // Standard error stays visible, so the keychain tool can say what is wrong. Standard input is closed.
    output = execSync(command, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true });
  } catch {
    throw new Error(`${name}_COMMAND failed.`);
  }
  const secret = output.split("\n", 1)[0]!.replace(/\r$/, "");
  if (!secret) throw new Error(`${name}_COMMAND printed nothing.`);
  return secret;
}
