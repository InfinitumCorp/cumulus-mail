/**
 * Types for the official HRVST collector (hrvst-usage.js beside this file, an unmodified copy of
 * Infinitum HRVST src/collector/hrvst-usage.js). Importing it defines `window.HRVSTUsage`.
 */
export {};

export type HrvstUsageProps = Record<string, string | number | boolean>;

export type HrvstUsage = {
  track(name: string, props?: HrvstUsageProps): void;
  enable(): Promise<boolean>;
  isEnabled(): boolean;
};

declare global {
  interface Window {
    HRVSTUsage?: { init(options: { app: string; endpoint: string; token: () => string | null }): HrvstUsage };
  }
}
