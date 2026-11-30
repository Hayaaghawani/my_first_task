const assert = require('node:assert/strict');
const test = require('node:test');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { createApp } = require('../dist/app');
const { MeController } = require('../dist/controllers');
const { loadConfig } = require('../dist/config/env');
const { MEMBER_PROFILE_BY_ID } = require('../dist/queries/member-profile');
const { MemberProfileService, ListingsService, SolrQueryBuilder, SolrService } = require('../dist/services');

const jwtConfig = {
  secret: 'e'.repeat(64),
  issuer: 'listings-service',
  audience: 'listings-api',
};

function makeToken(sub = '42') {
  return jwt.sign({ sub, roles: ['member'] }, jwtConfig.secret, {
    algorithm: 'HS256',
    expiresIn: 900,
    issuer: jwtConfig.issuer,
    audience: jwtConfig.audience,
  });
}

function makeApp(database, listingsService = { searchMemberListings: async () => ({ page: 1, total: 0, listings: [] }) }) {
  const config = loadConfig({
    SOLR_URL: 'http://solr.test/solr',
    RABBITMQ_URL: 'amqp://localhost:5672',
    DB_HOST: 'localhost',
    DB_USER: 'test-user',
    DB_NAME: 'opensooq_main',
    OS_PASSWORD_SALT: 'test-salt',
    JWT_SECRET: jwtConfig.secret,
    JWT_ISSUER: jwtConfig.issuer,
    JWT_AUDIENCE: jwtConfig.audience,
  });
  const unused = (_req, res) => res.sendStatus(501);
  return createApp({
    config,
    authController: { login: unused, refresh: unused, logout: unused },
    meController: new MeController(new MemberProfileService(database), listingsService),
    listingController: { getById: unused },
    listingsController: { search: unused, cities: unused },
    exportsController: { create: unused, getStatus: unused, download: unused, listAll: unused },
  });
}

test('GET /me/listings uses the token member id, fixed safe Solr fields, and 20-item paging', async () => {
  let requestedUrl;
  let databaseQueries = 0;
  const solr = new SolrService({
    queryBuilder: new SolrQueryBuilder('http://solr.test/solr'),
    timeoutMs: 100,
    fetchImpl: async (url) => {
      requestedUrl = new URL(url);
      return {
        ok: true,
        json: async () => ({
          response: {
            numFound: 21,
            docs: [{
              post_id: 123,
              title_t: 'Used car',
              price_d: 9500,
              price_currency_code_s: 'JOD',
              city_name_en_s: 'Amman',
              record_posted_dt: '2026-11-30T10:00:00Z',
              phone_s: '962791234567',
              member_id: 999,
              member_private_data_s: 'must-not-leak',
            }],
          },
        }),
      };
    },
  });
  const app = makeApp({ execute: async () => { databaseQueries += 1; return [[]]; } }, new ListingsService(solr));
  const response = await request(app).get('/me/listings?page=2&member_id=999')
    .send({ member_id: '888' })
    .set('Authorization', `Bearer ${makeToken('42')}`);

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    page: 2,
    total: 21,
    listings: [{
      post_id: 123,
      title_t: 'Used car',
      price_d: 9500,
      price_currency_code_s: 'JOD',
      city_name_en_s: 'Amman',
      record_posted_dt: '2026-11-30T10:00:00Z',
    }],
  });
  assert.equal(requestedUrl.pathname, '/solr/country12/select');
  assert.equal(requestedUrl.searchParams.get('fq'), 'member_id:42');
  assert.equal(requestedUrl.searchParams.get('sort'), 'record_posted_dt desc');
  assert.equal(requestedUrl.searchParams.get('start'), '20');
  assert.equal(requestedUrl.searchParams.get('rows'), '20');
  assert.equal(requestedUrl.searchParams.get('fl'), [
    'post_id', 'title_t', 'price_d', 'price_currency_code_s', 'city_name_en_s', 'record_posted_dt',
  ].join(','));
  assert.equal(requestedUrl.searchParams.get('fl').includes('phone_s'), false);
  assert.equal(JSON.stringify(response.body).includes('962791234567'), false);
  assert.equal(JSON.stringify(response.body).includes('must-not-leak'), false);
  assert.equal(databaseQueries, 0);
});

test('GET /me/listings defaults to page one and requires authentication', async () => {
  let requestCount = 0;
  const app = makeApp({ execute: async () => [[]] }, {
    searchMemberListings: async ({ memberId, page }) => {
      requestCount += 1;
      assert.equal(memberId, '42');
      return { page, total: 0, listings: [] };
    },
  });
  const unauthenticated = await request(app).get('/me/listings');
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers['www-authenticate'], 'Bearer');
  assert.equal(requestCount, 0);

  const authenticated = await request(app).get('/me/listings')
    .set('Authorization', `Bearer ${makeToken('42')}`);
  assert.equal(authenticated.status, 200);
  assert.deepEqual(authenticated.body, { page: 1, total: 0, listings: [] });
});

test('GET /me returns only the local profile fields for the authenticated member id', async () => {
  const calls = [];
  const profile = {
    id: 42,
    M_fisrt_name: 'Sam',
    M_last_name: 'Example',
    lang: 'en',
    countries_id: 12,
  };
  const database = {
    async execute(sql, values) {
      calls.push({ sql, values });
      return [[{ ...profile, password_hash: 'must-not-leak', active: 1, created_at: 'hidden' }]];
    },
  };

  const response = await request(makeApp(database)).get('/me')
    .set('Authorization', `Bearer ${makeToken()}`);

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, profile);
  assert.deepEqual(Object.keys(response.body).sort(), [
    'M_fisrt_name', 'M_last_name', 'countries_id', 'id', 'lang',
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sql, MEMBER_PROFILE_BY_ID);
  assert.match(MEMBER_PROFILE_BY_ID, /SELECT id, M_fisrt_name, M_last_name, lang, countries_id/);
  assert.deepEqual(calls[0].values, ['42']);
  assert.doesNotMatch(MEMBER_PROFILE_BY_ID, /password_hash|active|created_at/i);
});

test('GET /me rejects unauthenticated requests before querying the local database', async () => {
  let queryCount = 0;
  const app = makeApp({ execute: async () => { queryCount += 1; return [[]]; } });
  const response = await request(app).get('/me');

  assert.equal(response.status, 401);
  assert.equal(response.headers['www-authenticate'], 'Bearer');
  assert.deepEqual(response.body, { error: 'invalid_token' });
  assert.equal(queryCount, 0);
});

test('CORS preflight allows the Authorization header needed by GET /me', async () => {
  const app = makeApp({ execute: async () => [[]] });
  const response = await request(app).options('/me')
    .set('Origin', 'http://localhost:5173')
    .set('Access-Control-Request-Method', 'GET')
    .set('Access-Control-Request-Headers', 'authorization');

  assert.equal(response.status, 204);
  assert.equal(response.headers['access-control-allow-headers'], 'Content-Type, Authorization');
});

test('GET /me returns the standard 404 response when the member profile no longer exists', async () => {
  const app = makeApp({ execute: async () => [[]] });
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const response = await request(app).get('/me')
      .set('Authorization', `Bearer ${makeToken()}`);
    assert.equal(response.status, 404);
    assert.deepEqual(response.body, {
      error: {
        code: 'NOT_FOUND',
        message: 'The authenticated member profile was not found.',
      },
    });
  } finally {
    console.warn = originalWarn;
  }
});
