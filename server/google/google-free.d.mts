export class GoogleUnavailable extends Error {}
export interface GoogleMessage { role: string; content: string }
export interface GoogleChatOptions { tier?: "smart" | "fast"; maxTokens?: number; temperature?: number; signal?: AbortSignal }
export interface GoogleFree {
  chat(messages: GoogleMessage[], options?: GoogleChatOptions): Promise<string>;
  candidates(tier: "smart" | "fast"): Promise<string[]>;
}
export declare function stripThoughts(text: string): string;
export declare function createThoughtStripper(): (chunk: string, final?: boolean) => string;
export declare function rankModels(list: unknown): { smart: string[]; fast: string[] };
export declare function createGoogleFree(options: { apiKey: string; env?: Record<string, string | undefined>; fetch?: typeof fetch; now?: () => number; timeoutMs?: number }): GoogleFree;
export declare function googleFromEnv(env?: Record<string, string | undefined>, options?: { fetch?: typeof fetch }): GoogleFree | null;
