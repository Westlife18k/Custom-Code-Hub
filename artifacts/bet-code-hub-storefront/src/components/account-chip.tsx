import { useEffect, useState } from 'react';
import { Link, useLocation } from 'wouter';
import { logoutAccount, fetchAccount, type AccountUser } from '@/lib/account';

/**
 * Compact account control for the site header.
 *
 * Renders "Sign in" for guests and the customer's first name (with a sign-out
 * button) once a session exists. It reads the session from the HttpOnly cookie
 * via /api/auth/me, so no token is stored in the browser.
 */
export function AccountChip({ onNavigate }: { onNavigate?: () => void }) {
  const [, navigate] = useLocation();
  const [user, setUser] = useState<AccountUser | null | undefined>(undefined);
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    let active = true;
    fetchAccount()
      .then((found) => {
        if (active) setUser(found);
      })
      .catch(() => {
        if (active) setUser(null);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleSignOut = async () => {
    setSigningOut(true);
    try {
      await logoutAccount();
      setUser(null);
      onNavigate?.();
      navigate('/');
    } finally {
      setSigningOut(false);
    }
  };

  if (user === undefined) {
    // Reserve the space so the header does not jump when the answer arrives.
    return <span className="bch-account-chip is-placeholder" aria-hidden="true">&nbsp;</span>;
  }

  if (!user) {
    return (
      <Link className="bch-account-chip" href="/account" onClick={onNavigate} data-testid="link-account">
        Sign in
      </Link>
    );
  }

  const label = user.name?.trim().split(' ')[0] || user.email.split('@')[0] || 'Account';

  return (
    <span className="bch-account-group">
      <Link className="bch-account-chip is-signed-in" href="/my-codes" onClick={onNavigate} data-testid="link-account">
        {label}
      </Link>
      <button
        className="bch-account-signout"
        type="button"
        onClick={handleSignOut}
        disabled={signingOut}
        data-testid="button-account-signout"
      >
        {signingOut ? 'Signing out…' : 'Sign out'}
      </button>
    </span>
  );
}
