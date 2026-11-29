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
    exportsController: { create: unused(), getStatus: unused(), download: unused() },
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
