import { useState, type FormEvent } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import { ArrowRight, BadgeCheck, Loader2, LockKeyhole, ShieldCheck, Ticket, Wallet as WalletIcon } from 'lucide-react';
import { AccountApiError, loginAccount, registerAccount } from '@/lib/account';

type Mode = 'signin' | 'signup';

const BENEFITS = [
  { icon: Ticket, title: 'Every code in one place', copy: 'Codes you buy are saved to your account, so you never lose a reference number again.' },
  { icon: WalletIcon, title: 'One balance, always yours', copy: 'Top up your wallet once and pay for any package without retyping your details.' },
  { icon: ShieldCheck, title: 'Kept private', copy: 'Your password is hashed on the server and never stored in the browser.' },
];

/**
 * Sign in / create account.
 *
 * The session is set by the API as an HttpOnly cookie, so after a successful
 * submit the page simply navigates onward — there is no token to store here.
 */
export default function Account() {
  const [, navigate] = useLocation();
  const search = useSearch();
  const nextPath = new URLSearchParams(search).get('next') || '/my-codes';

  const [mode, setMode] = useState<Mode>('signin');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const switchMode = (next: Mode) => {
    setMode(next);
    setError(null);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setBusy(true);

    try {
      if (mode === 'signup') {
        await registerAccount({ email: email.trim(), password, name: name.trim() || undefined });
      } else {
        await loginAccount({ email: email.trim(), password });
      }
      navigate(nextPath);
    } catch (caught) {
      setError(
        caught instanceof AccountApiError
          ? caught.message
          : 'Something went wrong. Check your connection and try again.',
      );
    } finally {
      setBusy(false);
    }
  };

  const isSignup = mode === 'signup';

  return (
    <main className="bch">
      <div className="bch-topline">
        <span className="bch-topline-dot" />
        BKAY · Accounts
      </div>

      <div className="bch-shell">
        <header className="bch-header">
          <Link className="bch-brand" href="/" aria-label="BKAY home" data-testid="link-home-brand">
            <span className="bch-mark"><ShieldCheck size={18} strokeWidth={1.8} /></span>
            <span className="bch-brand-name">BKAY</span>
          </Link>
          <nav className="bch-nav bch-nav-static" aria-label="Main navigation">
            <Link href="/" data-testid="link-packages">Packages</Link>
            <Link href="/my-codes" data-testid="link-my-codes">My codes</Link>
            <Link href="/wallet" data-testid="link-wallet">Wallet</Link>
          </nav>
        </header>

        <section className="bch-account-page">
          <div className="bch-account-card">
            <div className="bch-account-head">
              <span className="bch-kicker"><span className="bch-kicker-line" /> {isSignup ? 'Create your account' : 'Welcome back'}</span>
              <h1>{isSignup ? 'Join BKAY' : 'Sign in to BKAY'}</h1>
              <p>
                {isSignup
                  ? 'Create an account so every code you buy stays attached to your email.'
                  : 'Sign in to see your codes, wallet balance and order history.'}
              </p>
            </div>

            <div className="bch-account-tabs" role="tablist" aria-label="Account mode">
              <button
                className={`bch-account-tab${!isSignup ? ' is-active' : ''}`}
                type="button"
                role="tab"
                aria-selected={!isSignup}
                onClick={() => switchMode('signin')}
                data-testid="tab-signin"
              >
                Sign in
              </button>
              <button
                className={`bch-account-tab${isSignup ? ' is-active' : ''}`}
                type="button"
                role="tab"
                aria-selected={isSignup}
                onClick={() => switchMode('signup')}
                data-testid="tab-signup"
              >
                Create account
              </button>
            </div>

            <form className="bch-account-form" onSubmit={submit} noValidate>
              {isSignup && (
                <label className="bch-field">
                  <span className="bch-field-label">Your name <em>(optional)</em></span>
                  <input
                    className="bch-field-input"
                    type="text"
                    name="name"
                    autoComplete="name"
                    maxLength={60}
                    placeholder="Kwame Mensah"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    data-testid="input-account-name"
                  />
                </label>
              )}

              <label className="bch-field">
                <span className="bch-field-label">Email</span>
                <input
                  className="bch-field-input"
                  type="email"
                  name="email"
                  autoComplete="email"
                  required
                  placeholder="you@example.com"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  data-testid="input-account-email"
                />
              </label>

              <label className="bch-field">
                <span className="bch-field-label">Password</span>
                <input
                  className="bch-field-input"
                  type="password"
                  name="password"
                  autoComplete={isSignup ? 'new-password' : 'current-password'}
                  required
                  minLength={8}
                  placeholder={isSignup ? 'At least 8 characters' : 'Your password'}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  data-testid="input-account-password"
                />
              </label>

              {error && (
                <p className="bch-form-error" role="alert" data-testid="text-account-error">
                  {error}
                </p>
              )}

              <button className="bch-button bch-button-block" type="submit" disabled={busy} data-testid="button-account-submit">
                {busy ? <Loader2 size={16} className="bch-spin" /> : null}
                {busy ? 'Please wait…' : isSignup ? 'Create account' : 'Sign in'}
                {!busy && <ArrowRight size={15} />}
              </button>

              <p className="bch-account-foot">
                <LockKeyhole size={13} />{' '}
                {isSignup
                  ? 'By creating an account you agree to pay only for the codes you choose.'
                  : 'Forgot your password? Ask the owner to reset it for you.'}
              </p>
            </form>
          </div>

          <aside className="bch-account-aside">
            <h2>Why create an account?</h2>
            <ul className="bch-account-benefits">
              {BENEFITS.map((benefit) => (
                <li className="bch-benefit" key={benefit.title}>
                  <span className="bch-benefit-icon"><benefit.icon size={16} strokeWidth={1.9} /></span>
                  <div>
                    <strong>{benefit.title}</strong>
                    <p>{benefit.copy}</p>
                  </div>
                </li>
              ))}
            </ul>
            <p className="bch-account-note">
              <BadgeCheck size={14} /> Sign up with the same email you use at checkout and your paid codes appear
              automatically on the My codes page.
            </p>
          </aside>
        </section>
      </div>
    </main>
  );
}
