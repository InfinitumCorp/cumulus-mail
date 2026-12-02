/**
 * Types for the official HRVST collector (hrvst-usage.js beside this file, an unmodified copy of
 * Infinitum HRVST src/collector/hrvst-usage.js). Importing it defines `window.HRVSTUsage`.
 */
export {};

export type HrvstUsageProps = Record<string, string | number | boolean>;

export type HrvstUsage = {
  track(name: string, props?: HrvstUsageProps): void;
  enable(): Promise<boolean>;
  clear(): void;
  isEnabled(): boolean;
  screen(route: string, from?: string): void;
  search(query: string, results: number, scope?: string): void;
  searchClick(position: number, scope?: string): void;
  feature(name: string, first?: boolean): void;
  exposure(experiment: string, variant: string): void;
  convert(experiment: string, goal?: string): void;
  assign(experiment: string, variants: string[], weights?: number[]): Promise<string>;
  error(kind: string, details?: { message?: string; source?: string; line?: number; route?: string; code?: string; fatal?: boolean }): void;
  timing(metric: string, value: number, route?: string): void;
  campaign(extra?: { install_source?: string }): void;
};

declare global {
  interface Window {
    HRVSTUsage?: { init(options: { app: string; endpoint: string; token: () => string | null; auto?: false | { errors?: boolean; vitals?: boolean };
      /** Signed-in person's Cumulus ID: unsent events are kept on the device only under it, and sent only for it. */
      owner?: () => string | null;
      /** Where unsent events wait across closes (default localStorage); null keeps them in memory only. */
      storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
    }): HrvstUsage };
  }
}
