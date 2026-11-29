const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash } = require('node:crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { createApp } = require('../dist/app');
const { AuthController } = require('../dist/controllers');
const { loadConfig } = require('../dist/config/env');
const { LOGIN_MEMBER, MEMBER_ROLES } = require('../dist/queries/auth');
const { AuthService, normalizePhoneNumber } = require('../dist/services');

const jwtConfig = {
  secret: 'b'.repeat(64),
  issuer: 'listings-service',
  audience: 'listings-api',
};
const passwordSalt = 'test-open-sooq-salt';

function md5SaltedPassword(password) {
  return createHash('md5').update(passwordSalt + password, 'utf8').digest('hex');
}

function makeRefreshCache(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    async get(key) {
      return values.has(key) ? structuredClone(values.get(key)) : null;
    },
    async set({ key, value }) { values.set(key, structuredClone(value)); },
    async delete(key) { return values.delete(key); },
  };
}

function refreshKey(token) {
  return `auth:refresh:${createHash('sha256').update(token, 'utf8').digest('hex')}`;
}

function buildApp(authController) {
  const config = loadConfig({
    SOLR_URL: 'http://solr.test/solr',
    RABBITMQ_URL: 'amqp://localhost:5672',
    DB_HOST: 'localhost',
    DB_USER: 'test-user',
    DB_NAME: 'opensooq_main',
    OS_PASSWORD_SALT: passwordSalt,
    JWT_SECRET: jwtConfig.secret,
    JWT_ISSUER: jwtConfig.issuer,
    JWT_AUDIENCE: jwtConfig.audience,
  });
  const unused = () => (_req, res) => res.sendStatus(501);
  return createApp({
    config,
    authController,
    meController: { getProfile: unused() },
    listingController: { getById: unused() },
    listingsController: { search: unused(), cities: unused() },
    exportsController: { create: unused(), getStatus: unused(), download: unused(), listAll: unused() },
  });
}

test('normalizes phone numbers to English digits and validates their length', () => {
  assert.equal(normalizePhoneNumber('+٩٦٢ (٧٩) ١٢٣-٤٥٦٧'), '962791234567');
  assert.equal(normalizePhoneNumber('٠٠٩٦٢ ٧٩١٢٣٤٥٦٧'), '962791234567');
  assert.equal(normalizePhoneNumber('1234567'), null);
  assert.equal(normalizePhoneNumber('1234567890123456'), null);
});

test('login queries OpenSooq and verifies the salted MD5 input against bcrypt', async () => {
  const passwordHash = await bcrypt.hash(md5SaltedPassword('correct horse'), 4);
  const calls = [];
  const cacheWrites = [];
  const database = {
    async execute(sql, values) {
      calls.push({ sql, values });
      if (sql === LOGIN_MEMBER) return [[{ id: 42, M_passw: passwordHash }]];
      if (sql === MEMBER_ROLES) return [[{ item_name: 'admin' }, { item_name: 'reports' }]];
      throw new Error('Unexpected SQL');
    },
  };
  const cache = { async set(input) { cacheWrites.push(input); } };

  const app = buildApp(new AuthController(new AuthService(database, cache, jwtConfig, passwordSalt)));
  const response = await request(app).post('/auth/login')
    .send({ phone: '+٩٦٢ (٧٩) ١٢٣-٤٥٦٧', password: 'correct horse' });

  assert.equal(response.status, 200);
  assert.equal(response.body.token_type, 'Bearer');
  assert.equal(response.body.expires_in, 900);
  assert.equal(typeof response.body.access_token, 'string');
  assert.equal(typeof response.body.refresh_token, 'string');
  assert.equal(Buffer.from(response.body.refresh_token, 'base64url').length, 32);
  assert.deepEqual(Object.keys(response.body).sort(), ['access_token', 'expires_in', 'refresh_token', 'token_type']);
  assert.equal(cacheWrites.length, 1);
  const tokenHash = createHash('sha256').update(response.body.refresh_token).digest('hex');
  assert.equal(cacheWrites[0].key, `auth:refresh:${tokenHash}`);
  assert.equal(cacheWrites[0].ttlSeconds, 604800);
  assert.deepEqual(calls.map((call) => call.sql), [LOGIN_MEMBER, MEMBER_ROLES]);
  assert.deepEqual(calls[0].values, ['962791234567']);
  assert.deepEqual(calls[1].values, [42]);
  assert.match(LOGIN_MEMBER, /LIMIT 2/);
  const decoded = jwt.verify(response.body.access_token, jwtConfig.secret, {
    issuer: jwtConfig.issuer,
    audience: jwtConfig.audience,
  });
  assert.deepEqual(Object.keys(decoded).sort(), ['aud', 'exp', 'iat', 'iss', 'roles', 'sub']);
  assert.deepEqual(decoded.roles, ['member', 'admin', 'reports']);
});

test('POST /auth/refresh rotates a refresh token and uses current database roles', async () => {
  const oldToken = 'refresh-token-for-test';
  const cache = makeRefreshCache({
    [refreshKey(oldToken)]: { memberId: 42, expiresAt: Date.now() + 60_000 },
  });
  const calls = [];
  const database = {
    async execute(sql, values) {
      calls.push({ sql, values });
      assert.equal(sql, MEMBER_ROLES);
      return [[{ item_name: 'admin' }]];
    },
  };
  const app = buildApp(new AuthController(new AuthService(database, cache, jwtConfig, passwordSalt)));

  const response = await request(app).post('/auth/refresh').send({ refresh_token: oldToken });
  assert.equal(response.status, 200);
  assert.equal(response.body.token_type, 'Bearer');
  assert.equal(response.body.expires_in, 900);
  assert.equal(Buffer.from(response.body.refresh_token, 'base64url').length, 32);
  assert.equal(cache.values.has(refreshKey(oldToken)), false);
  const rotatedRefreshRecord = cache.values.get(refreshKey(response.body.refresh_token));
  assert.equal(rotatedRefreshRecord.memberId, 42);
  assert.ok(rotatedRefreshRecord.expiresAt > Date.now());
  assert.ok(rotatedRefreshRecord.expiresAt <= Date.now() + 7 * 24 * 60 * 60 * 1000);
  assert.equal(cache.values.has(`auth:refresh:${response.body.refresh_token}`), false);
  const access = jwt.verify(response.body.access_token, jwtConfig.secret, {
    issuer: jwtConfig.issuer,
    audience: jwtConfig.audience,
  });
  assert.deepEqual(access.roles, ['member', 'admin']);
  assert.deepEqual(calls, [{ sql: MEMBER_ROLES, values: [42] }]);

  const reuse = await request(app).post('/auth/refresh').send({ refresh_token: oldToken });
  assert.equal(reuse.status, 401);
  assert.deepEqual(reuse.body, { error: 'invalid_refresh_token' });
});

test('expired refresh tokens are rejected and logout revokes a token with a 204 response', async () => {
  const expiredToken = 'expired-token';
  const logoutToken = 'logout-token';
  const cache = makeRefreshCache({
    [refreshKey(expiredToken)]: { memberId: 42, expiresAt: Date.now() - 1 },
    [refreshKey(logoutToken)]: { memberId: 42, expiresAt: Date.now() + 60_000 },
  });
  let roleQueries = 0;
  const service = new AuthService({
    execute: async () => { roleQueries += 1; return [[]]; },
  }, cache, jwtConfig, passwordSalt);
  const app = buildApp(new AuthController(service));

  const expired = await request(app).post('/auth/refresh').send({ refresh_token: expiredToken });
  assert.equal(expired.status, 401);
  assert.deepEqual(expired.body, { error: 'invalid_refresh_token' });
  assert.equal(roleQueries, 0);

  const logout = await request(app).post('/auth/logout').send({ refresh_token: logoutToken });
  assert.equal(logout.status, 204);
  assert.equal(cache.values.has(refreshKey(logoutToken)), false);
  const afterLogout = await request(app).post('/auth/refresh').send({ refresh_token: logoutToken });
  assert.equal(afterLogout.status, 401);
});

test('concurrent refresh requests can consume a token only once', async () => {
  const oldToken = 'concurrent-refresh-token';
  const cache = makeRefreshCache({
    [refreshKey(oldToken)]: { memberId: 42, expiresAt: Date.now() + 60_000 },
  });
  let roleQueries = 0;
  const app = buildApp(new AuthController(new AuthService({
    execute: async () => { roleQueries += 1; return [[]]; },
  }, cache, jwtConfig, passwordSalt)));

  const responses = await Promise.all([
    request(app).post('/auth/refresh').send({ refresh_token: oldToken }),
    request(app).post('/auth/refresh').send({ refresh_token: oldToken }),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 401]);
  assert.equal(roleQueries, 1);
});

test('invalid phone input does not query the database', async () => {
  let queryCount = 0;
  const service = new AuthService(
    { execute: async () => { queryCount += 1; return [[]]; } },
    { set: async () => {} },
    jwtConfig,
    passwordSalt,
  );
  assert.equal(await service.login({ phone: '1234567', password: 'anything' }), null);
  assert.equal(queryCount, 0);
});

test('wrong password and unknown phone return the same generic login error', async () => {
  const passwordHash = await bcrypt.hash(md5SaltedPassword('correct horse'), 4);
  const database = {
    async execute(sql, values) {
      if (sql === LOGIN_MEMBER && values[0] === '962791234567') {
        return [[{ id: 42, M_passw: passwordHash }]];
      }
      if (sql === LOGIN_MEMBER) return [[]];
      if (sql === MEMBER_ROLES) return [[]];
      throw new Error('Unexpected SQL');
    },
  };
  const app = buildApp(new AuthController(new AuthService(database, { set: async () => {} }, jwtConfig, passwordSalt)));
  const wrongPassword = await request(app).post('/auth/login').send({ phone: '962791234567', password: 'wrong' });
  const unknownPhone = await request(app).post('/auth/login').send({ phone: '962791234568', password: 'wrong' });
  assert.equal(wrongPassword.status, 401);
  assert.deepEqual(wrongPassword.body, { error: 'invalid_credentials' });
  assert.equal(unknownPhone.status, 401);
  assert.deepEqual(unknownPhone.body, { error: 'invalid_credentials' });
});

test('login dependency failures are reported as server errors, not invalid credentials', async () => {
  const database = {
    execute: async () => { throw new Error('database unavailable'); },
  };
  const app = buildApp(new AuthController(new AuthService(database, { set: async () => {} }, jwtConfig, passwordSalt)));
  const response = await request(app).post('/auth/login')
    .send({ phone: '962791234567', password: 'correct horse' });

  assert.equal(response.status, 500);
  assert.deepEqual(response.body, {
    error: { code: 'INTERNAL', message: 'Something went wrong' },
  });
});

test('zero or multiple matching member rows are rejected', async () => {
  for (const rows of [[], [{ id: 1, M_passw: 'unused' }, { id: 2, M_passw: 'unused' }]]) {
    const database = { execute: async () => [rows] };
    const service = new AuthService(database, { set: async () => {} }, jwtConfig, passwordSalt);
    assert.equal(await service.login({ phone: '962791234567', password: 'password' }), null);
  }
});

test('password verification supports PHP bcrypt, $2y$ hashes, and legacy MD5 rows', async () => {
  const { verifyPassword } = require('../dist/services');
  const legacyMd5 = md5SaltedPassword('correct horse');
  const bcryptHash = await bcrypt.hash(legacyMd5, 4);
  assert.equal(await verifyPassword('correct horse', bcryptHash, passwordSalt), true);
  assert.equal(await verifyPassword('correct horse', bcryptHash.replace(/^\$2b\$/, '$2y$'), passwordSalt), true);
  assert.equal(await verifyPassword('correct horse', legacyMd5, passwordSalt), true);
  assert.equal(await verifyPassword('wrong', bcryptHash, passwordSalt), false);
  assert.equal(await verifyPassword('wrong', legacyMd5, passwordSalt), false);
});
