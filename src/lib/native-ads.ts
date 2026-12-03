/**
 * The native shells' AdMob hook (apps/capacitor, plugin `CumulusAds`). Only the Capacitor Android and iOS
 * shells have it; on the web every call answers "not available". Google's User Messaging Platform says whether
 * the person must be able to reopen their ad privacy choices (EEA/UK, once they have been asked).
 */
type AdsPlugin = {
  privacyOptions?: () => Promise<{ required?: boolean }>;
  showPrivacyOptions?: () => Promise<void>;
};

function plugin(): AdsPlugin | null {
  if (typeof window === "undefined") return null;
  const cap = (window as unknown as { Capacitor?: { Plugins?: { CumulusAds?: AdsPlugin } } }).Capacitor;
  return cap?.Plugins?.CumulusAds ?? null;
}

/** True only inside a native shell, and only when UMP requires a privacy-options entry point. */
export async function adPrivacyOptionsRequired(): Promise<boolean> {
  const ads = plugin();
  if (!ads?.privacyOptions) return false;
  try {
    return (await ads.privacyOptions()).required === true;
  } catch {
    return false;
  }
}

export async function showAdPrivacyOptions(): Promise<void> {
  try {
    await plugin()?.showPrivacyOptions?.();
  } catch {
    // The form could not open; nothing else to do.
  }
}
