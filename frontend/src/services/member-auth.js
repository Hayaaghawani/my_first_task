const API_URL = (import.meta.env.VITE_API_URL || 'http://localhost:3001')
  .trim()
  .replace(/\/+$/, '');

const ACCESS_TOKEN_KEY = 'access_token';
const REFRESH_TOKEN_KEY = 'refresh_token';

function hasTokenPair(body) {
  return typeof body?.access_token === 'string'
    && body.access_token.length > 0
    && typeof body?.refresh_token === 'string'
    && body.refresh_token.length > 0;
}

function saveTokenPair(body) {
  if (!hasTokenPair(body)) return false;
  sessionStorage.setItem(ACCESS_TOKEN_KEY, body.access_token);
  sessionStorage.setItem(REFRESH_TOKEN_KEY, body.refresh_token);
  return true;
}

export function getAccessToken() {
  return sessionStorage.getItem(ACCESS_TOKEN_KEY);
}

export function clearSession() {
  sessionStorage.removeItem(ACCESS_TOKEN_KEY);
  sessionStorage.removeItem(REFRESH_TOKEN_KEY);
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export async function loginMember(phone, password) {
  const response = await fetch(`${API_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, password }),
  });
  const body = await readJson(response);

  if (!response.ok) {
    const error = new Error('Login failed');
    error.status = response.status;
    throw error;
  }
  if (!saveTokenPair(body)) {
    throw new Error('The authentication service returned an invalid response');
  }
}

async function refreshSession() {
  const refreshToken = sessionStorage.getItem(REFRESH_TOKEN_KEY);
  if (!refreshToken) return false;

  const response = await fetch(`${API_URL}/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: refreshToken }),
  });
  if (!response.ok) return false;
  return saveTokenPair(await readJson(response));
}

function expireSession() {
  clearSession();
  window.location.replace('/login.html?expired=1');
}

export async function fetchMemberListings(page) {
  const requestListings = () => fetch(`${API_URL}/me/listings?page=${page}`, {
    headers: { Authorization: `Bearer ${getAccessToken()}` },
  });

  let response = await requestListings();
  if (response.status !== 401) return response;

  let refreshed = false;
  try {
    refreshed = await refreshSession();
  } catch {
    refreshed = false;
  }
  if (!refreshed) {
    expireSession();
    return null;
  }

  response = await requestListings();
  if (response.status === 401) {
    expireSession();
    return null;
  }
  return response;
}

export async function logoutMember() {
  const refreshToken = sessionStorage.getItem(REFRESH_TOKEN_KEY);
  const response = await fetch(`${API_URL}/auth/logout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: refreshToken }),
  });
  if (!response.ok) {
    throw new Error('The server could not confirm logout');
  }
}
