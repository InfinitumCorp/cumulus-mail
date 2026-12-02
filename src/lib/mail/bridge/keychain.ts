/**
 * The bridge's app password in the operating system's own secret store, so it is not kept in a file or
 * typed into a shell each time: macOS Keychain (`security`), Windows DPAPI for the current user
 * (PowerShell `ConvertFrom-SecureString`, written to a file only that user can decrypt), Linux Secret
 * Service (`secret-tool`). The secret always goes over stdin, never on a command line other processes see.
 */
import { spawn } from "node:child_process";
import path from "node:path";

export const KEYCHAIN_SERVICE = "cumulus-mail-bridge";
const ACCOUNT = "app-password";

export type Runner = (command: string, args: string[], stdin: string) => Promise<{ code: number; stdout: string }>;

export const runProcess: Runner = (command, args, stdin) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout }));
    child.stdin.end(stdin);
  });

/** Only an app password's shape is stored or returned, so nothing else can be smuggled through. */
const TOKEN = /^cmb_[A-Za-z0-9_-]{16,200}$/;

const psQuote = (value: string) => `'${value.replace(/'/g, "''")}'`;

export function keychainCommands(platform: NodeJS.Platform, home: string) {
  const dpapiFile = path.win32.join(home, "app-password.dpapi");
  if (platform === "darwin") {
    return {
      // `security -i` reads its commands from stdin; -U replaces an existing item.
      save: (token: string) => ({ command: "security", args: ["-i"], stdin: `add-generic-password -U -a ${ACCOUNT} -s ${KEYCHAIN_SERVICE} -w ${token}\n` }),
      load: () => ({ command: "security", args: ["find-generic-password", "-a", ACCOUNT, "-s", KEYCHAIN_SERVICE, "-w"], stdin: "" }),
    };
  }
  if (platform === "win32") {
    const ps = (script: string) => ["-NoProfile", "-NonInteractive", "-Command", script];
    return {
      save: (token: string) => ({
        command: "powershell.exe",
        args: ps(`$t = [Console]::In.ReadToEnd().Trim(); ConvertTo-SecureString $t -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -Encoding ascii -Path ${psQuote(dpapiFile)}`),
        stdin: token,
      }),
      load: () => ({
        command: "powershell.exe",
        args: ps(
          `$s = Get-Content -Path ${psQuote(dpapiFile)} | ConvertTo-SecureString; [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))`,
        ),
        stdin: "",
      }),
    };
  }
  return {
    save: (token: string) => ({ command: "secret-tool", args: ["store", "--label=Cumulus Mail bridge", "service", KEYCHAIN_SERVICE, "account", ACCOUNT], stdin: token }),
    load: () => ({ command: "secret-tool", args: ["lookup", "service", KEYCHAIN_SERVICE, "account", ACCOUNT], stdin: "" }),
  };
}

export async function saveToken(token: string, options: { platform?: NodeJS.Platform; home: string; run?: Runner }): Promise<void> {
  if (!TOKEN.test(token)) throw new Error("That is not an app password (cmb_…).");
  const step = keychainCommands(options.platform ?? process.platform, options.home).save(token);
  const result = await (options.run ?? runProcess)(step.command, step.args, step.stdin);
  if (result.code !== 0) throw new Error(`Could not save the app password with ${step.command}.`);
}

/** The stored app password, or null when there is none (or the store cannot be reached). */
export async function loadToken(options: { platform?: NodeJS.Platform; home: string; run?: Runner }): Promise<string | null> {
  const step = keychainCommands(options.platform ?? process.platform, options.home).load();
  try {
    const result = await (options.run ?? runProcess)(step.command, step.args, step.stdin);
    const token = result.stdout.trim();
    return result.code === 0 && TOKEN.test(token) ? token : null;
  } catch {
    return null;
  }
}
