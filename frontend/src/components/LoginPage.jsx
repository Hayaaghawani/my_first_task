import { useState } from 'react';
import { loginMember } from '../services/member-auth.js';

export default function LoginPage() {
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const searchParams = new URLSearchParams(window.location.search);
  const [error, setError] = useState(() => {
    if (searchParams.get('expired') === '1') {
      return 'Your session has ended. Please sign in again.';
    }
    if (searchParams.get('logout_failed') === '1') {
      return 'Your local session was cleared, but the server could not confirm logout.';
    }
    return '';
  });
  const [isSubmitting, setIsSubmitting] = useState(false);

  async function handleSubmit(event) {
    event.preventDefault();
    setError('');
    setIsSubmitting(true);

    try {
      await loginMember(phone, password);
      window.location.assign('/my-listings.html');
    } catch (loginError) {
      if (loginError.status === 401) {
        setError('Wrong phone number or password');
      } else if (loginError.status === 429) {
        setError('Too many tries, wait 15 minutes');
      } else {
        setError('Could not sign in. Please try again.');
      }
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <main className="page-shell">
      <header className="page-header">
        <p className="eyebrow">OpenSooq</p>
        <h1>Sign in</h1>
        <p className="page-intro">Sign in to see and manage your listings.</p>
      </header>

      <form className="search-panel auth-form" onSubmit={handleSubmit}>
        <label>
          Phone number
          <input
            type="tel"
            name="phone"
            autoComplete="tel"
            inputMode="tel"
            value={phone}
            onChange={(event) => setPhone(event.target.value)}
            required
          />
        </label>
        <label>
          Password
          <input
            type="password"
            name="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
        </label>
        {error && <p className="auth-error" role="alert">{error}</p>}
        <button type="submit" disabled={isSubmitting}>
          {isSubmitting ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </main>
  );
}
