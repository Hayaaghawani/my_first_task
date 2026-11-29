const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { errorHandler } = require('../dist/middleware/error-handler');
const { requireAuth, requireRole } = require('../dist/middleware/auth');

const jwtConfig = {
  secret: 'c'.repeat(64),
  issuer: 'listings-service',
  audience: 'listings-api',
};

function makeToken(claims = {}, options = {}) {
  return jwt.sign(
    { sub: '42', roles: ['member'], ...claims },
    options.secret ?? jwtConfig.secret,
    {
      algorithm: options.algorithm ?? 'HS256',
      issuer: options.issuer ?? jwtConfig.issuer,
      audience: options.audience ?? jwtConfig.audience,
      expiresIn: options.expiresIn ?? 900,
    },
  );
}

function makeApp() {
  const app = express();
  app.get('/private', requireAuth(jwtConfig), (req, res) => {
    res.status(200).json(req.user);
  });
  app.get('/admin', requireAuth(jwtConfig), requireRole('admin'), (req, res) => {
    res.status(200).json({ member_id: req.user.id });
  });
  app.use(errorHandler);
  return app;
}

test('requireAuth verifies Bearer tokens and attaches only id and roles without a database', async () => {
  const app = makeApp();
  const response = await request(app).get('/private')
    .set('Authorization', `Bearer ${makeToken({ roles: ['member', 'admin'] })}`);

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { id: '42', roles: ['member', 'admin'] });
});

test('missing, malformed, expired, incorrectly signed, or disallowed-algorithm tokens get exact 401 response', async () => {
  const app = makeApp();
  const invalidTokens = [
    undefined,
    'Bearer token with spaces',
    makeToken({}, { expiresIn: -1 }),
    makeToken({}, { secret: 'd'.repeat(64) }),
    makeToken({}, { algorithm: 'HS384' }),
    makeToken({}, { issuer: 'another-issuer' }),
    makeToken({}, { audience: 'another-audience' }),
  ];

  for (const token of invalidTokens) {
    const req = request(app).get('/private');
    if (token !== undefined) req.set('Authorization', `Bearer ${token}`);
    const response = await req;
    assert.equal(response.status, 401);
    assert.equal(response.headers['www-authenticate'], 'Bearer');
    assert.deepEqual(response.body, { error: 'invalid_token' });
  }
});

test('requireAuth rejects tokens with missing, malformed, or unexpected claims', async () => {
  const app = makeApp();
  const invalidClaims = [
    { roles: undefined },
    { roles: 'admin' },
    { roles: [''] },
    { sub: 'not-a-member-id' },
    { extra: 'unexpected' },
  ];

  for (const claims of invalidClaims) {
    const response = await request(app).get('/private')
      .set('Authorization', `Bearer ${makeToken(claims)}`);
    assert.equal(response.status, 401);
    assert.equal(response.headers['www-authenticate'], 'Bearer');
    assert.deepEqual(response.body, { error: 'invalid_token' });
  }
});

test('requireRole allows admins and returns 403 using the standard application error body otherwise', async () => {
  const app = makeApp();
  const allowed = await request(app).get('/admin')
    .set('Authorization', `Bearer ${makeToken({ roles: ['member', 'admin'] })}`);
  assert.equal(allowed.status, 200);
  assert.deepEqual(allowed.body, { member_id: '42' });

  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const denied = await request(app).get('/admin')
      .set('Authorization', `Bearer ${makeToken({ roles: ['member'] })}`);
    assert.equal(denied.status, 403);
    assert.deepEqual(denied.body, {
      error: {
        code: 'FORBIDDEN',
        message: 'You do not have permission to access this resource.',
      },
    });
  } finally {
    console.warn = originalWarn;
  }
});

test('requireRole without requireAuth rejects missing authentication as invalid_token', async () => {
  const app = express();
  app.get('/admin', requireRole('admin'), (_req, res) => res.sendStatus(200));
  const response = await request(app).get('/admin');
  assert.equal(response.status, 401);
  assert.equal(response.headers['www-authenticate'], 'Bearer');
  assert.deepEqual(response.body, { error: 'invalid_token' });
});
