package app.cumuluscloud.mail;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * The interstitial hook for the web app: `Capacitor.Plugins.CumulusAds.showInterstitial()` resolves
 * `{ shown: boolean }`. Nothing calls it on its own; the banner needs no call. `privacyOptions()` resolves
 * `{ required: boolean }` and `showPrivacyOptions()` reopens Google's UMP choices (Settings, Privacy).
 */
@CapacitorPlugin(name = "CumulusAds")
public class CumulusAdsPlugin extends Plugin {
    @PluginMethod
    public void showInterstitial(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            JSObject answer = new JSObject();
            CumulusAds ads = getActivity() instanceof MainActivity ? ((MainActivity) getActivity()).ads() : null;
            answer.put("shown", ads != null && ads.showInterstitial());
            call.resolve(answer);
        });
    }

    @PluginMethod
    public void privacyOptions(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            CumulusAds ads = getActivity() instanceof MainActivity ? ((MainActivity) getActivity()).ads() : null;
            JSObject answer = new JSObject();
            answer.put("required", ads != null && ads.privacyOptionsRequired());
            call.resolve(answer);
        });
    }

    @PluginMethod
    public void showPrivacyOptions(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            CumulusAds ads = getActivity() instanceof MainActivity ? ((MainActivity) getActivity()).ads() : null;
            if (ads != null && ads.privacyOptionsRequired()) ads.showPrivacyOptions();
            call.resolve();
        });
    }
}
