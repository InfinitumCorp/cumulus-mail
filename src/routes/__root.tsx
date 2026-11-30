import { createRootRoute, HeadContent, Outlet, Scripts } from '@tanstack/react-router';
import { AuthProvider } from '@/lib/auth/provider';
import { PreviewHostBridge } from '@/components/preview-host-bridge';
import { AmplitudeInit } from '@/lib/amplitude-init';
import { Language } from '@/components/language';
import { ServiceWorker } from '@/components/service-worker';
import { ThemeBoot } from '@/components/theme';
import appCss from '../styles.css?url';

const APP_NAME = 'Cumulus://Mail';

export const Route = createRootRoute({
  head: () => (
    <HeadContent>
      <meta charSet='utf-8' />
      <meta name='viewport' content='width=device-width, initial-scale=1.0' />
      <link rel='stylesheet' href={appCss} />
    </HeadContent>
  ),
  component: () => {
    return (
      <AuthProvider>
        <PreviewHostBridge>
          <AmplitudeInit>
            <Language>
              <ServiceWorker />
              <ThemeBoot />
              <Outlet />
            </Language>
          </AmplitudeInit>
        </PreviewHostBridge>
      </AuthProvider>
    );
  }
});

export default APP_NAME;