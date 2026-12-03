package app.cumuluscloud.mail;

import android.app.Activity;
import android.os.SystemClock;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import androidx.annotation.NonNull;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.google.android.gms.ads.AdListener;
import com.google.android.gms.ads.AdRequest;
import com.google.android.gms.ads.AdSize;
import com.google.android.gms.ads.AdView;
import com.google.android.gms.ads.FullScreenContentCallback;
import com.google.android.gms.ads.LoadAdError;
import com.google.android.gms.ads.MobileAds;
import com.google.android.gms.ads.interstitial.InterstitialAd;
import com.google.android.gms.ads.interstitial.InterstitialAdLoadCallback;
import com.google.android.ump.ConsentInformation;
import com.google.android.ump.ConsentRequestParameters;
import com.google.android.ump.UserMessagingPlatform;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * AdMob for the native shell, without touching the web UI: an anchored adaptive banner under the WebView and an
 * interstitial the web app may ask for (CumulusAdsPlugin). Consent comes first (Google UMP); nothing is
 * requested until UMP says ads may be requested. Ad unit ids come from BuildConfig (TEST ids unless a release
 * build was given production ones, see app/build.gradle).
 */
final class CumulusAds {
    private static final String TAG = "CumulusAds";
    /** At most one interstitial in this window, whatever the web asks. */
    static final long INTERSTITIAL_GAP_MS = 3 * 60 * 1000;

    private final Activity activity;
    private final AtomicBoolean started = new AtomicBoolean(false);
    private FrameLayout bannerSlot;
    private AdView banner;
    private InterstitialAd interstitial;
    private boolean interstitialLoading;
    private long lastInterstitialAt = -INTERSTITIAL_GAP_MS;

    CumulusAds(Activity activity) {
        this.activity = activity;
    }

    static boolean enabled() {
        return BuildConfig.ADMOB_ENABLED;
    }

    /** Make room for the banner under the existing content (the WebView), then ask for consent and start. */
    void attach() {
        if (!enabled()) return;
        ViewGroup content = activity.findViewById(android.R.id.content);
        if (content == null || content.getChildCount() == 0) return;
        View page = content.getChildAt(0);
        content.removeView(page);

        LinearLayout column = new LinearLayout(activity);
        column.setOrientation(LinearLayout.VERTICAL);
        column.addView(page, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        bannerSlot = new FrameLayout(activity);
        bannerSlot.setVisibility(View.GONE);
        column.addView(bannerSlot, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        content.addView(column, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        // Edge to edge: keep the banner above the navigation bar.
        ViewCompat.setOnApplyWindowInsetsListener(bannerSlot, (view, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.navigationBars());
            view.setPadding(bars.left, 0, bars.right, bars.bottom);
            return insets;
        });

        ConsentInformation consent = UserMessagingPlatform.getConsentInformation(activity);
        consent.requestConsentInfoUpdate(
            activity,
            new ConsentRequestParameters.Builder().build(),
            () -> UserMessagingPlatform.loadAndShowConsentFormIfRequired(activity, formError -> {
                if (formError != null) Log.w(TAG, "consent form: " + formError.getMessage());
                if (consent.canRequestAds()) start();
            }),
            requestError -> Log.w(TAG, "consent update: " + requestError.getMessage())
        );
        // Consent given in an earlier session: no need to wait for the update.
        if (consent.canRequestAds()) start();
    }

    private void start() {
        if (!started.compareAndSet(false, true)) return;
        new Thread(() -> {
            MobileAds.initialize(activity, status -> {});
            activity.runOnUiThread(() -> {
                loadBanner();
                loadInterstitial();
            });
        }, "admob-init").start();
    }

    private void loadBanner() {
        if (bannerSlot == null || activity.isFinishing()) return;
        banner = new AdView(activity);
        banner.setAdUnitId(BuildConfig.ADMOB_BANNER_ID);
        banner.setAdSize(adaptiveSize());
        banner.setAdListener(new AdListener() {
            @Override
            public void onAdLoaded() {
                bannerSlot.setVisibility(View.VISIBLE);
            }

            @Override
            public void onAdFailedToLoad(@NonNull LoadAdError error) {
                // No fill or offline: give the space back to the page.
                bannerSlot.setVisibility(View.GONE);
                Log.i(TAG, "banner: " + error.getMessage());
            }
        });
        bannerSlot.addView(banner, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER_HORIZONTAL));
        banner.loadAd(new AdRequest.Builder().build());
    }

    private AdSize adaptiveSize() {
        DisplayMetrics metrics = activity.getResources().getDisplayMetrics();
        int widthDp = (int) (metrics.widthPixels / metrics.density);
        return AdSize.getLargeAnchoredAdaptiveBannerAdSize(activity, widthDp);
    }

    private void loadInterstitial() {
        if (interstitial != null || interstitialLoading || !started.get()) return;
        interstitialLoading = true;
        InterstitialAd.load(activity, BuildConfig.ADMOB_INTERSTITIAL_ID, new AdRequest.Builder().build(), new InterstitialAdLoadCallback() {
            @Override
            public void onAdLoaded(@NonNull InterstitialAd ad) {
                interstitialLoading = false;
                interstitial = ad;
            }

            @Override
            public void onAdFailedToLoad(@NonNull LoadAdError error) {
                interstitialLoading = false;
                Log.i(TAG, "interstitial: " + error.getMessage());
            }
        });
    }

    /**
     * Show the interstitial if one is loaded and none was shown in the last INTERSTITIAL_GAP_MS. Answers whether
     * it was shown. Must run on the UI thread.
     */
    boolean showInterstitial() {
        long now = SystemClock.elapsedRealtime();
        if (interstitial == null || now - lastInterstitialAt < INTERSTITIAL_GAP_MS) {
            loadInterstitial();
            return false;
        }
        InterstitialAd ad = interstitial;
        interstitial = null;
        lastInterstitialAt = now;
        ad.setFullScreenContentCallback(new FullScreenContentCallback() {
            @Override
            public void onAdDismissedFullScreenContent() {
                loadInterstitial();
            }
        });
        ad.show(activity);
        return true;
    }

    /** Whether Google's UMP says the person must be able to reopen the consent choices (EEA/UK, once asked). */
    boolean privacyOptionsRequired() {
        return enabled() && UserMessagingPlatform.getConsentInformation(activity).getPrivacyOptionsRequirementStatus()
            == ConsentInformation.PrivacyOptionsRequirementStatus.REQUIRED;
    }

    /** Reopen the UMP privacy options form. Must run on the UI thread. */
    void showPrivacyOptions() {
        UserMessagingPlatform.showPrivacyOptionsForm(activity, formError -> {
            if (formError != null) Log.w(TAG, "privacy options: " + formError.getMessage());
            if (UserMessagingPlatform.getConsentInformation(activity).canRequestAds()) start();
        });
    }

    void resume() {
        if (banner != null) banner.resume();
    }

    void pause() {
        if (banner != null) banner.pause();
    }

    void destroy() {
        if (banner != null) banner.destroy();
        banner = null;
        interstitial = null;
    }
}
