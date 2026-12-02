import UIKit
import Capacitor

/// The Capacitor page, plus the CumulusAds plugin (the interstitial hook).
class CumulusBridgeViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(CumulusAdsPlugin())
    }
}

/// Holds the page and, under it, a slot for the AdMob banner. The slot has no height until an ad has loaded, so
/// with no ad (no consent, no fill, offline, ads off) the page fills the screen exactly as before.
final class CumulusAdsContainerViewController: UIViewController {
    private let page: UIViewController
    private let slot = UIView()
    private var collapsed: NSLayoutConstraint!
    private var begun = false

    init(bridge: UIViewController) {
        page = bridge
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not used")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        addChild(page)
        page.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(page.view)
        page.didMove(toParent: self)

        slot.translatesAutoresizingMaskIntoConstraints = false
        slot.clipsToBounds = true
        slot.isHidden = true
        view.addSubview(slot)

        collapsed = slot.heightAnchor.constraint(equalToConstant: 0)
        NSLayoutConstraint.activate([
            page.view.topAnchor.constraint(equalTo: view.topAnchor),
            page.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            page.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            page.view.bottomAnchor.constraint(equalTo: slot.topAnchor),
            slot.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            slot.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            slot.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            collapsed,
        ])

        CumulusAds.shared.onBannerLoaded = { [weak self] banner in self?.show(banner) }
        CumulusAds.shared.onBannerFailed = { [weak self] in self?.hideBanner() }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        // After the first layout, so the banner width and safe area are known.
        guard !begun else { return }
        begun = true
        CumulusAds.shared.begin(from: self)
    }

    private func show(_ banner: UIView) {
        guard banner.superview !== slot else { return }
        slot.subviews.forEach { $0.removeFromSuperview() }
        banner.translatesAutoresizingMaskIntoConstraints = false
        slot.addSubview(banner)
        collapsed.isActive = false
        NSLayoutConstraint.activate([
            banner.topAnchor.constraint(equalTo: slot.topAnchor),
            banner.centerXAnchor.constraint(equalTo: slot.centerXAnchor),
            banner.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
        ])
        slot.isHidden = false
    }

    private func hideBanner() {
        slot.subviews.forEach { $0.removeFromSuperview() }
        slot.isHidden = true
        collapsed.isActive = true
    }

    // The page decides the status bar and home indicator, as it did when it was the root.
    override var childForStatusBarStyle: UIViewController? { page }
    override var childForStatusBarHidden: UIViewController? { page }
    override var childForHomeIndicatorAutoHidden: UIViewController? { page }
}
