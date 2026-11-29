const assert = require('node:assert/strict');
const test = require('node:test');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createApp } = require('../dist/app');
const { loadConfig } = require('../dist/config/env');
const { ExportsController, AuthController, ListingController, ListingsController, MeController } = require('../dist/controllers');
const { ExportStore } = require('../dist/exports');
const { ExportService } = require('../dist/services');

const jwtConfig = {
  secret: 'a'.repeat(64),
  issuer: 'test-issuer',
  audience: 'test-audience',
};

function makeToken(memberId, roles = ['member']) {
  return jwt.sign({ roles }, jwtConfig.secret, {
    algorithm: 'HS256',
    subject: String(memberId),
    issuer: jwtConfig.issuer,
    audience: jwtConfig.audience,
    expiresIn: '1h',
  });
}

function createMemoryCache() {
  const data = new Map();
  return {
    async get(key) {
      return data.has(key) ? structuredClone(data.get(key)) : null;
    },
    async set({ key, value }) { data.set(key, structuredClone(value)); },
    async add({ key, value }) {
      if (data.has(key)) return false;
      data.set(key, structuredClone(value));
      return true;
    },
    async delete(key) { return data.delete(key); },
    async increment(key) {
      const next = (data.get(key) ?? 0) + 1;
      data.set(key, next);
      return next;
    },
  };
}

test('export authentication, ownership, admin listing, and public search follow the required access rules', async (t) => {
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
  const directory = await mkdtemp(join(tmpdir(), 'exports-auth-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const store = new ExportStore(createMemoryCache());
  const service = new ExportService({
    store,
    publisher: { publish: () => true, waitForConfirms: async () => {} },
    exportsDirectory: directory,
  });
  const unused = (_request, response) => response.sendStatus(501);
  const app = createApp({
    config,
    authController: new AuthController({ login: unused }),
    meController: new MeController({ getById: async () => null }),
    listingController: new ListingController({ getById: async () => null }),
    listingsController: new ListingsController({
      search: async () => ({ results: [] }),
      listCities: async () => [],
    }),
    exportsController: new ExportsController(service),
  });

  const memberAToken = makeToken(101);
  const memberBToken = makeToken(202);
  const adminToken = makeToken(303, ['admin']);
  const filters = { country: 'jo', category: 'CarsForSale' };

  const createA = await request(app).post('/exports').set('Authorization', `Bearer ${memberAToken}`).send(filters);
  assert.equal(createA.status, 202);
  const exportA = createA.body.id;
  assert.equal((await store.get(exportA)).member_id, '101');

  const createB = await request(app).post('/exports').set('Authorization', `Bearer ${memberBToken}`).send(filters);
  assert.equal(createB.status, 202);
  assert.notEqual(createB.body.id, exportA, 'deduplication must be scoped to the owner');

  assert.equal((await request(app).get(`/exports/${exportA}`).set('Authorization', `Bearer ${memberAToken}`)).status, 200);
  assert.equal((await request(app).get(`/exports/${exportA}`).set('Authorization', `Bearer ${memberBToken}`)).status, 404);
  assert.equal((await request(app).get(`/exports/${exportA}/file`).set('Authorization', `Bearer ${memberBToken}`)).status, 404);
  assert.equal((await request(app).post('/exports').send(filters)).status, 401);
  assert.equal((await request(app).get(`/exports/${exportA}`)).status, 401);
  assert.equal((await request(app).get(`/exports/${exportA}/file`)).status, 401);

  const waiting = await store.get(exportA);
  await store.save({
    id: waiting.id,
    member_id: waiting.member_id,
    filterKey: waiting.filterKey,
    createdAt: waiting.createdAt,
    status: 'completed',
    attempts: 1,
    rowCount: 1,
  });
  await writeFile(join(directory, `${exportA}-export.csv`), 'id,title\r\n1,Car\r\n');
  const download = await request(app).get(`/exports/${exportA}/file`).set('Authorization', `Bearer ${memberAToken}`);
  assert.equal(download.status, 200);

  assert.equal((await request(app).get('/admin/exports').set('Authorization', `Bearer ${memberAToken}`)).status, 403);
  const adminList = await request(app).get('/admin/exports').set('Authorization', `Bearer ${adminToken}`);
  assert.equal(adminList.status, 200);
  assert.deepEqual(new Set(adminList.body.exports.map((item) => item.member_id)), new Set(['101', '202']));
  assert.equal((await request(app).get('/admin/exports')).status, 401);
  assert.equal((await request(app).get('/listings?country=jo&category=CarsForSale')).status, 200);
});
