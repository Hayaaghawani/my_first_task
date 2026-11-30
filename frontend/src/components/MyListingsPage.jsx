import { useEffect, useState } from 'react';
import {
  clearSession,
  fetchMemberListings,
  getAccessToken,
  logoutMember,
} from '../services/member-auth.js';

const PAGE_SIZE = 20;

function displayValue(value) {
  return value === null || value === undefined || value === '' ? '—' : String(value);
}

function displayPrice(price, currency) {
  if (price === null || price === undefined || price === '') return '—';
  return currency ? `${price} ${currency}` : String(price);
}

function displayDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? String(value)
    : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(date);
}

export default function MyListingsPage() {
  const [page, setPage] = useState(1);
  const [listings, setListings] = useState([]);
  const [total, setTotal] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!getAccessToken()) {
      window.location.replace('/login.html');
      return undefined;
    }

    let active = true;
    setIsLoading(true);
    setError('');

    fetchMemberListings(page)
      .then(async (response) => {
        if (!response || !active) return;
        let body;
        try {
          body = await response.json();
        } catch {
          throw new Error('The listings service returned an invalid response');
        }

        if (!response.ok) {
          throw new Error('Could not load your listings. Please try again.');
        }
        if (!Array.isArray(body?.listings) || !Number.isFinite(body?.total)) {
          throw new Error('The listings service returned an invalid response');
        }

        setListings(body.listings);
        setTotal(body.total);
      })
      .catch((requestError) => {
        if (active) {
          setError(requestError.message || 'Could not load your listings. Please try again.');
        }
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    return () => {
      active = false;
    };
  }, [page]);

  async function handleLogout() {
    setIsLoggingOut(true);
    let logoutFailed = false;
    try {
      await logoutMember();
    } catch {
      logoutFailed = true;
    } finally {
      clearSession();
      window.location.assign(logoutFailed ? '/login.html?logout_failed=1' : '/login.html');
    }
  }

  return (
    <main className="page-shell listings-shell">
      <header className="page-header member-header">
        <div>
          <p className="eyebrow">OpenSooq</p>
          <h1>My listings</h1>
          <p className="page-intro">Your posted listings, all in one place.</p>
        </div>
        <button
          className="secondary-button"
          type="button"
          onClick={handleLogout}
          disabled={isLoggingOut}
        >
          Log out
        </button>
      </header>

      <section className="search-panel member-listings-panel" aria-label="Your listings">
        {error && <p className="error-message" role="alert">{error}</p>}
        {isLoading ? (
          <div className="loading-state" role="status">
            <span className="spinner" aria-hidden="true" />
            <span>Loading your listings…</span>
          </div>
        ) : !error && listings.length === 0 ? (
          <p className="empty-results">You have no listings yet.</p>
        ) : !error ? (
          <>
            <div className="table-scroll">
              <table className="member-listings-table">
                <thead>
                  <tr>
                    <th scope="col">Title</th>
                    <th scope="col">Price</th>
                    <th scope="col">City</th>
                    <th scope="col">Posted</th>
                  </tr>
                </thead>
                <tbody>
                  {listings.map((listing) => (
                    <tr key={String(listing.post_id)}>
                      <td>{displayValue(listing.title_t)}</td>
                      <td>{displayPrice(listing.price_d, listing.price_currency_code_s)}</td>
                      <td>{displayValue(listing.city_name_en_s)}</td>
                      <td>{displayDate(listing.record_posted_dt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="member-pagination">
              <span className="muted-text">{total} listings</span>
              <div className="pagination">
                <button
                  type="button"
                  className="pagination-button"
                  onClick={() => setPage((current) => current - 1)}
                  disabled={page <= 1 || isLoading}
                >
                  Previous
                </button>
                <span className="muted-text">Page {page}</span>
                <button
                  type="button"
                  className="pagination-button"
                  onClick={() => setPage((current) => current + 1)}
                  disabled={page * PAGE_SIZE >= total || isLoading}
                >
                  Next
                </button>
              </div>
            </div>
          </>
        ) : null}
      </section>
    </main>
  );
}
