import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "app.cumuluscloud.mail",
  appName: "Cumulus Mail",
  webDir: "www",
  server: {
    url: "https://mail.cumuluscloud.app",
    androidScheme: "https",
    // Sign-in is a full-page redirect to Cumulus ID and back. Hosts not listed here open in the system
    // browser, where the session cookie would land outside the app and the person would come back
    // signed out. The ru.* hosts are the mirrors that load in Russia without a VPN. Every other link
    // (links in mail) still opens in the system browser.
    allowNavigation: ["id.cumuluscloud.app", "ru.id.cumuluscloud.app", "ru.mail.cumuluscloud.app"],
  },
};

export default config;
