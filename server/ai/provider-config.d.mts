export declare const KINDS: string[];
export interface ProviderConfig { name: string; kind: "openai" | "anthropic" | "gemini"; baseUrl?: string; apiKey?: string; headers: Record<string, string>; priority: number; smart: string[] | "auto"; fast: string[] | "auto" }
export declare function validateEntry(raw: unknown, env?: Record<string, string | undefined>): ProviderConfig | null;
export declare function parseProviders(env?: Record<string, string | undefined>, options?: { warn?: (m: string) => void; readFile?: (path: string, enc: string) => string }): ProviderConfig[];
