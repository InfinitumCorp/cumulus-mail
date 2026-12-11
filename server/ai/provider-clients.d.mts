export class ProviderUnavailable extends Error {}
export interface ProviderMessage { role: string; content: string }
export interface ProviderChatOptions { tier?: "smart" | "fast"; maxTokens?: number; temperature?: number; signal?: AbortSignal }
export interface Provider { name: string; kind: string; priority: number; chat(messages: ProviderMessage[], options?: ProviderChatOptions): Promise<string> }
type Env = Record<string, string | undefined>;
export declare function createProvider(cfg: unknown, options?: { fetch?: typeof fetch; now?: () => number }): Provider;
export declare function providersFromEnv(env?: Env, options?: { fetch?: typeof fetch; warn?: (m: string) => void; now?: () => number }): Provider[];
