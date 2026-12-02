package app.cumuluscloud.mail;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private CumulusAds ads;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(CumulusAdsPlugin.class);
        super.onCreate(savedInstanceState);
        ads = new CumulusAds(this);
        ads.attach();
    }

    CumulusAds ads() {
        return ads;
    }

    @Override
    public void onResume() {
        super.onResume();
        if (ads != null) ads.resume();
    }

    @Override
    public void onPause() {
        if (ads != null) ads.pause();
        super.onPause();
    }

    @Override
    public void onDestroy() {
        if (ads != null) ads.destroy();
        super.onDestroy();
    }
}
