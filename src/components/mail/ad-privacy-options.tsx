import { useEffect, useState } from "react";
import { adPrivacyOptionsRequired, showAdPrivacyOptions } from "@/lib/native-ads";

/** Google UMP asks apps with ads to let people reopen their ad privacy choices. Shown only when it applies. */
export function AdPrivacyOptions() {
  const [required, setRequired] = useState(false);
  useEffect(() => {
    let live = true;
    void adPrivacyOptionsRequired().then((value) => live && setRequired(value));
    return () => {
      live = false;
    };
  }, []);
  if (!required) return null;
  return (
    <button
      type="button"
      className="mt-2 block underline underline-offset-4"
      onClick={() => void showAdPrivacyOptions()}
    >
      Ad privacy choices
    </button>
  );
}
