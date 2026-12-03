import UIKit
import AppTrackingTransparency
import Capacitor
import GoogleMobileAds
import UserMessagingPlatform

/// AdMob for the native shell, without touching the web UI: an anchored adaptive banner under the page and an
/// interstitial the web app may ask for (`Capacitor.Plugins.CumulusAds.showInterstitial()`). Consent comes first
/// (Google UMP); nothing is requested until UMP says ads may be requested. Ad unit ids come from Info.plist, which
/// takes them from the ADMOB_* build settings: Google's TEST ids unless a release build is given production ones
/// (`xcodebuild ADMOB_APP_ID=... ADMOB_BANNER_ID=... ADMOB_INTERSTITIAL_ID=...`). ADMOB_ENABLED=NO turns ads off.
final class CumulusAds: NSObject, BannerViewDelegate, FullScreenContentDelegate {
    static let shared = CumulusAds()
    /// At most one interstitial in this window, whatever the web asks.
    static let interstitialGap: TimeInterval = 3 * 60

    private var started = false
    private var interstitial: InterstitialAd?
    private var interstitialLoading = false
    private var lastInterstitialAt: Date = .distantPast
    private weak var presenter: UIViewController?
    var onBannerLoaded: ((BannerView) -> Void)?
    var onBannerFailed: (() -> Void)?

    static var enabled: Bool {
        (Bundle.main.object(forInfoDictionaryKey: "CumulusAdMobEnabled") as? String)?.uppercased() != "NO"
    }

    private static func unit(_ key: String) -> String? {
        guard let value = Bundle.main.object(forInfoDictionaryKey: key) as? String,
              value.hasPrefix("ca-app-pub-") else { return nil }
        return value
    }

    /// Ask for consent (shows Google's form only where the law needs it), then start the SDK.
    func begin(from controller: UIViewController) {
        guard CumulusAds.enabled else { return }
        presenter = controller
        ConsentInformation.shared.requestConsentInfoUpdate(with: RequestParameters()) { [weak self, weak controller] error in
            if let error { NSLog("CumulusAds consent update: \(error.localizedDescription)") }
            guard let controller else { return }
            ConsentForm.loadAndPresentIfRequired(from: controller) { formError in
                if let formError { NSLog("CumulusAds consent form: \(formError.localizedDescription)") }
                if ConsentInformation.shared.canRequestAds { self?.askTrackingThenStart() }
            }
        }
        // Consent given in an earlier session: no need to wait for the update.
        if ConsentInformation.shared.canRequestAds { askTrackingThenStart() }
    }

    /// App Tracking Transparency comes before the first ad request, so personalized ads need the person's yes.
    /// Whatever the answer, ads start: without permission the SDK serves non-personalized ads (no IDFA).
    private func askTrackingThenStart() {
        guard !started else { return }
        if ATTrackingManager.trackingAuthorizationStatus == .notDetermined {
            // The system only shows the prompt while the app is active.
            DispatchQueue.main.async { [weak self] in
                ATTrackingManager.requestTrackingAuthorization { _ in
                    DispatchQueue.main.async { self?.start() }
                }
            }
        } else {
            start()
        }
    }

    private func start() {
        guard !started else { return }
        started = true
        MobileAds.shared.start { [weak self] _ in
            DispatchQueue.main.async {
                self?.loadBanner()
                self?.loadInterstitial()
            }
        }
    }

    private func loadBanner() {
        guard let controller = presenter, let unitID = CumulusAds.unit("CumulusAdMobBannerID") else { return }
        let width = controller.view.frame.inset(by: controller.view.safeAreaInsets).width
        let banner = BannerView(adSize: currentOrientationAnchoredAdaptiveBanner(width: width))
        banner.adUnitID = unitID
        banner.rootViewController = controller
        banner.delegate = self
        banner.load(Request())
    }

    func bannerViewDidReceiveAd(_ bannerView: BannerView) {
        onBannerLoaded?(bannerView)
    }

    func bannerView(_ bannerView: BannerView, didFailToReceiveAdWithError error: Error) {
        // No fill or offline: the page keeps the whole screen.
        NSLog("CumulusAds banner: \(error.localizedDescription)")
        onBannerFailed?()
    }

    private func loadInterstitial() {
        guard started, interstitial == nil, !interstitialLoading,
              let unitID = CumulusAds.unit("CumulusAdMobInterstitialID") else { return }
        interstitialLoading = true
        InterstitialAd.load(with: unitID, request: Request()) { [weak self] ad, error in
            self?.interstitialLoading = false
            if let error { NSLog("CumulusAds interstitial: \(error.localizedDescription)") }
            ad?.fullScreenContentDelegate = self
            self?.interstitial = ad
        }
    }

    /// Show the interstitial if one is loaded and none was shown in the last `interstitialGap`. Main thread only.
    func showInterstitial() -> Bool {
        guard let ad = interstitial, let controller = presenter,
              Date().timeIntervalSince(lastInterstitialAt) >= CumulusAds.interstitialGap else {
            loadInterstitial()
            return false
        }
        interstitial = nil
        lastInterstitialAt = Date()
        ad.present(from: controller)
        return true
    }

    /// Whether Google's UMP says the person must be able to reopen the consent choices (EEA/UK, once asked).
    var privacyOptionsRequired: Bool {
        CumulusAds.enabled && ConsentInformation.shared.privacyOptionsRequirementStatus == .required
    }

    /// Reopen the UMP privacy options form. Main thread only.
    func showPrivacyOptions() {
        guard privacyOptionsRequired, let controller = presenter else { return }
        ConsentForm.presentPrivacyOptionsForm(from: controller) { [weak self] formError in
            if let formError { NSLog("CumulusAds privacy options: \(formError.localizedDescription)") }
            if ConsentInformation.shared.canRequestAds { self?.askTrackingThenStart() }
        }
    }

    func adDidDismissFullScreenContent(_ ad: FullScreenPresentingAd) {
        loadInterstitial()
    }
}

/// The interstitial hook for the web app; resolves `{ shown: boolean }`. Nothing calls it on its own.
@objc(CumulusAdsPlugin)
public class CumulusAdsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CumulusAdsPlugin"
    public let jsName = "CumulusAds"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "showInterstitial", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "privacyOptions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "showPrivacyOptions", returnType: CAPPluginReturnPromise)
    ]

    @objc func showInterstitial(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            call.resolve(["shown": CumulusAds.shared.showInterstitial()])
        }
    }

    @objc func privacyOptions(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            call.resolve(["required": CumulusAds.shared.privacyOptionsRequired])
        }
    }

    @objc func showPrivacyOptions(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            CumulusAds.shared.showPrivacyOptions()
            call.resolve()
        }
    }
}
