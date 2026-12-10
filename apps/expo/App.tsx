import { Linking } from "react-native";
import { WebView } from "react-native-webview";

/**
 * Hosts that stay inside the app: Mail itself and Cumulus ID, whose sign-in (and "Create a Cumulus ID")
 * is a full-page redirect that has to come back here signed in. The ru.* hosts are the mirrors that load
 * in Russia without a VPN. Any other link (a link in a message) opens in the system browser, so a page
 * from a sender never shows inside the Cumulus Mail app.
 */
const IN_APP_HOSTS = new Set([
  "mail.cumuluscloud.app",
  "id.cumuluscloud.app",
  "ru.mail.cumuluscloud.app",
  "ru.id.cumuluscloud.app",
]);

function staysInApp(url: string): boolean {
  if (url === "about:blank") return true;
  // A file the page made itself (a backup or an export download) is a blob: URL of the page's origin.
  if (url.startsWith("blob:")) return staysInApp(url.slice("blob:".length));
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && IN_APP_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

/** The installed app is the website. Nothing here restyles mail. */
export default function App() {
  return (
    <WebView
      source={{ uri: "https://mail.cumuluscloud.app" }}
      originWhitelist={["https://*"]}
      setSupportMultipleWindows={false}
      onShouldStartLoadWithRequest={(request) => {
        if (staysInApp(request.url)) return true;
        void Linking.openURL(request.url).catch(() => undefined);
        return false;
      }}
    />
  );
}
