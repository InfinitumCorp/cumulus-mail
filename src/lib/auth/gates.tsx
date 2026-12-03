import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Navigate } from "@tanstack/react-router";
import { SIGN_IN_PROVIDERS, authEnabled, signIn, signOut } from "./client";
import { hasGateSessionMarker } from "./gate-session-marker";
import { resolveSignInGateState } from "./sign-in-gate";
import { socialSignInHint, type SocialProvider } from "./social-providers";
import { signInErrorFromUrl, signInErrorKind, type SignInErrorKind } from "./sign-in-errors";
import { useCurrentUser, useCurrentUserState } from "./use-current-user";

const subscribeToNothing = () => () => {};
const noGateSessionOnServer = () => false;

/**
 * Auth state components — plain wrappers around `useCurrentUserState()`.
 *
 * With auth on, visitors are signed out until they authenticate — in the sandbox
 * live preview too, which does real sign-in. The shared dev user appears only
 * when auth is disabled (`VITE_AUTH_ENABLED=false`, the shipped default).
 * While the session is still resolving, gates that care about signed-out state
 * render nothing so there's no signed-out flash on hard reload.
 */

/** Where `RedirectToSignIn` sends signed-out visitors. Create this route. */
export const SIGN_IN_PATH = "/login";

/** Render children only when a user is present (real session, or the disabled-auth dev user). */
export function SignedIn({ children }: { children: ReactNode }) {
  const { user } = useCurrentUserState();
  return user ? <>{children}</> : null;
}

/**
 * Render children only once we KNOW the visitor is signed out (`isPending` has
 * cleared and there is no user). Hidden while the session is still loading.
 */
export function SignedOut({ children }: { children: ReactNode }) {
  const { user, isPending } = useCurrentUserState();
  if (isPending || user) return null;
  return <>{children}</>;
}

/**
 * Client-side redirect to the sign-in route (TanStack `<Navigate>` — NOT a full
 * `window.location` reload). A hard navigation re-bootstraps the SPA and re-runs
 * session loading, which feels like a second "Loading…" on /login.
 *
 * Guard routes by waiting out `isPending` first (see `use-current-user`), then
 * render this.
 */
export function RedirectToSignIn({ to = SIGN_IN_PATH }: { to?: string }) {
  return <Navigate to={to} />;
}

export function SignInGate({
  children,
  fallback,
}: {
  children: ReactNode;
  fallback?: ReactNode;
}) {
  const { user, isPending } = useCurrentUserState();
  const state = resolveSignInGateState({ isPending, hasUser: user !== null });
  if (state === "pending") return null;
  if (state === "signed_in") return <>{children}</>;
  return <>{fallback ?? <SignInButtons />}</>;
}

/**
 * "Sign in with Cumulus ID", then "Create a Cumulus ID" for people without one.
 * Both run the same Cumulus ID flow and land back here signed in.
 */
export function SignInButtons() {
  const [error, setError] = useState<SignInErrorKind | null>(null);
  const [busy, setBusy] = useState(false);
  const [social, setSocial] = useState<SocialProvider[]>([]);
  // Google and Apple are offered inside Cumulus ID; name them only if its provider list says so.
  useEffect(() => {
    let live = true;
    fetch("/api/social-providers")
      .then((r) => (r.ok ? r.json() : null))
      .then((b: { providers?: SocialProvider[] } | null) => live && setSocial(Array.isArray(b?.providers) ? b.providers : []))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  const hint = socialSignInHint(social);
  // A sign-in that failed at Cumulus ID comes back here with ?error=…: say so, then tidy the URL.
  useEffect(() => {
    const kind = signInErrorFromUrl(window.location.search);
    if (!kind) return;
    setError(kind);
    const url = new URL(window.location.href);
    url.searchParams.delete("error");
    url.searchParams.delete("error_description");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }, []);
  return (
    <div className="flex w-full max-w-sm flex-col gap-2">
      {SIGN_IN_PROVIDERS.map((p) => (
        <button
          key={p.providerId}
          type="button"
          disabled={busy}
          onClick={() => {
            setError(null);
            setBusy(true);
            void signIn(p.providerId, { callbackURL: "/" }).catch((e: unknown) => {
              setBusy(false);
              setError(signInErrorKind(e));
            });
          }}
          className={
            p.create
              ? "w-full cursor-pointer rounded-none border border-neutral-300 px-4 py-2 hover:bg-neutral-100 disabled:cursor-wait dark:border-neutral-700 dark:hover:bg-neutral-900"
              : "w-full cursor-pointer rounded-none border border-black bg-black px-4 py-2 text-white hover:opacity-90 disabled:cursor-wait dark:border-white dark:bg-white dark:text-black"
          }
        >
          {p.label}
        </button>
      ))}
      {error && (
        <p role="alert" data-sign-in-error={error} className="text-sm opacity-70">
          {error === "rate_limited" ? (
            <>Too many sign-in attempts from this network. Wait a few minutes, then try again.</>
          ) : error === "popup_blocked" ? (
            <>Your browser blocked the sign-in window. Allow pop-ups for this site, then try again.</>
          ) : error === "cancelled" ? (
            <>Sign-in was cancelled. Nothing changed; you can try again.</>
          ) : error === "offline" ? (
            <>Could not reach the server. Check your connection, then try again.</>
          ) : error === "provider" ? (
            <>Sign-in did not finish at Cumulus ID. Try again; if it keeps happening, Cumulus ID may be down for a moment.</>
          ) : (
            <>Sign-in failed. Please try again.</>
          )}
        </p>
      )}
      {hint ? <p className="text-xs opacity-60">{hint}</p> : null}
      <p className="mt-2 text-xs opacity-60">
        Lost access to your Cumulus ID? Recover it at Cumulus ID first. Your mail stays here and opens again when you sign in.
      </p>
    </div>
  );
}

/** Full-page sign-in for signed-out visitors: Cumulus ID only. */
export function SignInScreen({ title }: { title: string }) {
  return (
    <main className="grid min-h-dvh place-items-center bg-white px-4 text-black dark:bg-black dark:text-white">
      <div className="flex w-full max-w-sm flex-col items-center gap-6">
        <h1 className="text-xl font-medium">{title}</h1>
        <SignInButtons />
      </div>
    </main>
  );
}

/**
 * Minimal signed-in identity chip + sign-out. Restyle freely (see the
 * `design-ui` skill). Sign-out is only shown when auth is enabled (the
 * disabled-auth dev user has nothing to sign out of) and the session is not
 * gate-materialized — behind the gate the next request signs the viewer
 * straight back in, so a sign-out control there is a broken loop.
 */
export function UserButton() {
  const user = useCurrentUser();
  // Sign-out can take a moment (and can fail when deployed), so the control
  // shows it is working and cannot be fired twice.
  const [signingOut, setSigningOut] = useState(false);
  const gateSession = useSyncExternalStore(
    subscribeToNothing,
    hasGateSessionMarker,
    noGateSessionOnServer,
  );
  if (!user) return null;
  const label = user.displayName ?? user.primaryEmail ?? "Account";
  return (
    <div className="flex items-center gap-2">
      {user.profileImageUrl ? (
        <img
          src={user.profileImageUrl}
          alt=""
          className="h-8 w-8 rounded-full object-cover"
        />
      ) : (
        <span className="grid h-8 w-8 place-items-center rounded-full bg-black/10 text-sm font-medium dark:bg-white/20">
          {label.charAt(0).toUpperCase()}
        </span>
      )}
      <span className="text-sm font-medium">{label}</span>
      {authEnabled && !gateSession && (
        <button
          type="button"
          disabled={signingOut}
          onClick={() => {
            setSigningOut(true);
            // Success navigates away; on failure re-enable so it can be retried.
            void signOut().catch(() => setSigningOut(false));
          }}
          className="cursor-pointer text-sm underline-offset-4 opacity-70 hover:underline disabled:cursor-wait disabled:no-underline"
        >
          {signingOut ? "Signing out…" : "Sign out"}
        </button>
      )}
    </div>
  );
}
