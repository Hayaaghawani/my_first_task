const assert = require('node:assert/strict');
const test = require('node:test');
const { mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { loadConfig } = require('../dist/config/env');
const { ListingController } = require('../dist/controllers/listing.controller');
const { ListingsController } = require('../dist/controllers/listings.controller');
const { ExportsController } = require('../dist/controllers/exports.controller');
const { AppError, ErrorCode } = require('../dist/errors/app-error');
const { errorHandler } = require('../dist/middleware/error-handler');
const { notFoundHandler } = require('../dist/middleware/not-found');
const { validateQuery } = require('../dist/middleware/validate-query');
const { validateBody } = require('../dist/middleware/validate-body');
const { validateParams } = require('../dist/middleware/validate-params');
const { listingsQuerySchema } = require('../dist/schemas/listings.schema');
const { exportIdSchema, exportMessageSchema, exportRequestSchema } = require('../dist/schemas/exports.schema');
const { normalizeListingFilters } = require('../dist/schemas/listing-filters.schema');
const { createExportFilterKey } = require('../dist/exports/export-filter-key');
const { ExportStore } = require('../dist/exports/export-store');
const { CsvFileWriter, mapListingToCsvRow } = require('../dist/exports/csv-file-writer');
const { CsvExportService, ExportRowLimitError } = require('../dist/services/csv-export.service');
const { ExportJobProcessor } = require('../dist/services/export-job-processor');
const { ExportsRunConsumer } = require('../dist/consumers/exports-run.consumer');
const { ExportsFailedConsumer } = require('../dist/consumers/exports-failed.consumer');
const { ExportWorkerRuntime } = require('../dist/worker-runtime');
const { ExportService } = require('../dist/services/export.service');
const { ListingsService, getPagingMeta } = require('../dist/services/listings.service');
const { SolrQueryBuilder } = require('../dist/services/solr/solr-query.builder');
const { SolrService } = require('../dist/services/solr/solr.service');

const validEnvironment = {
  SOLR_URL: 'http://solr.test/solr',
  RABBITMQ_URL: 'amqp://localhost:5672',
  DB_HOST: 'localhost',
  DB_USER: 'test-user',
  DB_NAME: 'test-db',
};

function createListingsQuery(overrides = {}) {
  return listingsQuerySchema.parse({
    country: 'jo',
    category: 'CarsForSale',
    ...overrides,
  });
}

function createResponse() {
  return {
    headersSent: false,
    locals: {},
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function createBrokerMessage(payload, headers = {}) {
  return {
    content: Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)),
    fields: { redelivered: false },
    properties: { headers },
  };
}

function createSettlementChannel() {
  return {
    acknowledgements: [],
    rejections: [],
    ack(message) { this.acknowledgements.push(message); },
    reject(message, requeue) { this.rejections.push({ message, requeue }); },
  };
}

function handleError(error, path = '/listings') {
  const response = createResponse();
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = () => {};
  console.error = () => {};
  try {
    errorHandler(error, { method: 'GET', originalUrl: path }, response, (nextError) => {
      throw nextError;
    });
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
  }
  return response;
}

test('loads and validates application configuration once', () => {
  const config = loadConfig(validEnvironment);
  assert.equal(config.port, 3001);
  assert.equal(config.solrTimeoutMs, 3000);
  assert.equal(config.solrUrl, 'http://solr.test/solr');
  assert.throws(() => loadConfig({ ...validEnvironment, SOLR_URL: 'file:///tmp/solr' }));
  assert.throws(() => loadConfig({ ...validEnvironment, SOLR_TIMEOUT_MS: '0' }));
});

test('validates query fields, applies defaults, and rejects unsafe years', () => {
  const query = createListingsQuery();
  assert.equal(query.page, 1);
  assert.equal(query.perPage, 20);
  assert.equal(query.lang, 'ar');
  assert.equal(query.sortBy, 'record_posted_time_i');
  assert.equal(query.sortOrder, 'desc');
  assert.equal(query.hasImages, false);
  assert.equal(query.countryCore, 'country12');

  for (const [input, expectedField] of [
    [{ country: 'unknown', category: 'CarsForSale' }, 'country'],
    [{ country: 'jo', category: 'Cars For Sale' }, 'category'],
    [{ country: 'jo', category: 'CarsForSale', page: '0' }, 'page'],
    [{ country: 'jo', category: 'CarsForSale', per_page: '51' }, 'per_page'],
    [{ country: 'jo', category: 'CarsForSale', year_from: '9999999999' }, 'year_from'],
    [{ country: 'jo', category: 'CarsForSale', year_from: '2020', year_to: '2010' }, 'year_from'],
    [{ country: 'jo', category: 'CarsForSale', title: ['car', 'truck'] }, 'title'],
  ]) {
    const result = listingsQuerySchema.safeParse(input);
    assert.equal(result.success, false);
    if (!result.success) assert.equal(result.error.issues[0].path[0], expectedField);
  }
});

test('export filters reuse listing validation and produce a stable duplicate key', () => {
  const input = exportRequestSchema.parse({
    country: 'jo',
    category: 'CarsForSale',
    title: ' Toyota ',
    year_from: '2018',
    has_images: 'true',
  });
  const filters = normalizeListingFilters(input);

  assert.equal(filters.title, 'Toyota');
  assert.equal(filters.hasImages, true);
  assert.equal(filters.yearFrom, 2018);
  assert.equal('page' in filters, false);
  const equivalentInput = exportRequestSchema.parse({
    category: 'CarsForSale',
    country: 'JO',
    year_from: '2018',
    has_images: '1',
    title: 'Toyota',
  });
  assert.equal(createExportFilterKey(input), createExportFilterKey(equivalentInput));
  assert.equal(exportRequestSchema.safeParse({
    country: 'jo',
    category: 'CarsForSale',
    year_from: '9999999999',
  }).success, false);
});

test('export creation waits for publisher confirm before returning the accepted export', async () => {
  const filters = exportRequestSchema.parse({ country: 'jo', category: 'CarsForSale' });
  const savedRecords = new Map();
  let publishCall;
  let confirmRequested = false;
  let confirmPublished;
  const confirmPromise = new Promise((resolve) => { confirmPublished = resolve; });
  const store = {
    findExportByFilterKey: async () => null,
    clearDuplicateLookup: async () => true,
    createWaiting: async (record) => {
      savedRecords.set(record.id, record);
      return true;
    },
    save: async (record) => { savedRecords.set(record.id, record); },
  };
  const publisher = {
    publish: (...args) => { publishCall = args; return true; },
    waitForConfirms: async () => {
      confirmRequested = true;
      await confirmPromise;
    },
  };
  const service = new ExportService({ store, publisher, exportsDirectory: '/tmp/exports' });
  const creation = service.create({ filters });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(confirmRequested, true);
  assert.equal(publishCall[0], 'exports');
  assert.equal(publishCall[1], 'run');
  const message = JSON.parse(publishCall[2].toString('utf8'));
  assert.equal(message.id, [...savedRecords.keys()][0]);
  assert.deepEqual(message.filters, filters);

  let returned = false;
  creation.then(() => { returned = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(returned, false);

  confirmPublished();
  const result = await creation;
  assert.deepEqual(result, { id: message.id });
});

test('duplicate export filters return the waiting export id without publishing again', async () => {
  const filters = exportRequestSchema.parse({ country: 'jo', category: 'CarsForSale' });
  const existing = {
    id: '5222bf90-4e7f-48ec-bd3f-a69d15990cd8',
    filterKey: createExportFilterKey(filters),
    createdAt: new Date().toISOString(),
    status: 'waiting',
    attempts: 0,
  };
  let publishes = 0;
  const service = new ExportService({
    store: {
      findExportByFilterKey: async () => existing,
      clearDuplicateLookup: async () => true,
      createWaiting: async () => { throw new Error('should not create'); },
      save: async () => { throw new Error('should not save'); },
    },
    publisher: {
      publish: () => { publishes += 1; return true; },
      waitForConfirms: async () => {},
    },
    exportsDirectory: '/tmp/exports',
  });

  assert.deepEqual(await service.create({ filters }), { id: existing.id });
  assert.equal(publishes, 0);
});

test('completed export filters return the completed id without publishing again', async () => {
  const filters = exportRequestSchema.parse({ country: 'jo', category: 'CarsForSale' });
  const existing = {
    id: '5222bf90-4e7f-48ec-bd3f-a69d15990cd8',
    filterKey: createExportFilterKey(filters),
    createdAt: new Date().toISOString(),
    status: 'completed',
    attempts: 1,
    rowCount: 720,
  };
  let publishes = 0;
  const service = new ExportService({
    store: {
      findExportByFilterKey: async () => existing,
      clearDuplicateLookup: async () => true,
      createWaiting: async () => { throw new Error('should not create'); },
      save: async () => { throw new Error('should not save'); },
    },
    publisher: {
      publish: () => { publishes += 1; return true; },
      waitForConfirms: async () => {},
    },
    exportsDirectory: '/tmp/exports',
  });

  assert.deepEqual(await service.create({ filters }), { id: existing.id });
  assert.equal(publishes, 0);
});

test('export status storage uses a namespaced cache and reserves duplicate keys once', async () => {
  const { randomUUID } = require('node:crypto');
  const filters = exportRequestSchema.parse({ country: 'jo', category: 'CarsForSale' });
  const values = new Map();
  const cache = {
    async get(key) {
      const value = values.get(key);
      return value === undefined ? null : JSON.parse(JSON.stringify(value));
    },
    async set({ key, value }) {
      values.set(key, JSON.parse(JSON.stringify(value)));
    },
    async add({ key, value }) {
      if (values.has(key)) return false;
      values.set(key, JSON.parse(JSON.stringify(value)));
      return true;
    },
    async delete(key) {
      return values.delete(key);
    },
  };
  const store = new ExportStore(cache);
  const filterKey = createExportFilterKey(filters);
  const waitingRecords = [randomUUID(), randomUUID()].map((id) => ({
    id,
    status: 'waiting',
    filterKey,
    createdAt: new Date().toISOString(),
    attempts: 0,
  }));

  const outcomes = await Promise.all(waitingRecords.map((record) => store.createWaiting(record)));
  assert.equal(outcomes.filter(Boolean).length, 1);
  const accepted = waitingRecords[outcomes.indexOf(true)];
  assert.deepEqual(await store.get(accepted.id), accepted);
  assert.deepEqual(await store.findExportByFilterKey(filterKey), accepted);
  assert.equal(values.has(`exports:filter:${filterKey}`), true);

  const completed = { ...accepted, status: 'completed', attempts: 1, rowCount: 10 };
  await store.save(completed);
  assert.deepEqual(await store.findExportByFilterKey(filterKey), completed);

  const failed = { ...completed, status: 'failed', attempts: 3, lastError: 'Solr is unavailable.' };
  await store.save(failed);
  assert.equal(await store.findExportByFilterKey(filterKey), null);
  assert.equal(values.has(`exports:filter:${filterKey}`), false);
});

test('validation middleware turns invalid query values into a field-specific AppError', async () => {
  const request = { query: { country: 'jo', category: 'CarsForSale', year_from: '9999999999' } };
  const response = createResponse();
  let validationError;

  await new Promise((resolve) => {
    validateQuery(listingsQuerySchema)(request, response, (error) => {
      validationError = error;
      resolve();
    });
  });

  assert.ok(validationError instanceof AppError);
  assert.equal(validationError.status, 400);
  assert.equal(validationError.code, ErrorCode.INVALID_INPUT);
  assert.equal(validationError.field, 'year_from');
  assert.match(validationError.publicMessage, /2100/);
});

test('export body validation stores the parsed filters and identifies invalid fields', async () => {
  const validRequest = { body: { country: 'JO', category: 'CarsForSale', year_from: '2020' } };
  const validResponse = createResponse();
  await new Promise((resolve, reject) => {
    validateBody(exportRequestSchema)(validRequest, validResponse, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  assert.equal(validResponse.locals.validatedBody.country, 'jo');
  assert.equal(validResponse.locals.validatedBody.year_from, '2020');

  const invalidRequest = { body: { country: 'jo', category: 'CarsForSale', year_from: '9999999999' } };
  const invalidResponse = createResponse();
  let validationError;
  await new Promise((resolve) => {
    validateBody(exportRequestSchema)(invalidRequest, invalidResponse, (error) => {
      validationError = error;
      resolve();
    });
  });
  assert.ok(validationError instanceof AppError);
  assert.equal(validationError.status, 400);
  assert.equal(validationError.field, 'year_from');
});

test('export controller returns 202 and builds the status URL from its mounted path', async () => {
  const controller = new ExportsController({ create: async () => ({ id: 'export-123' }) });
  const response = createResponse();
  response.locals.validatedBody = { country: 'jo', category: 'CarsForSale' };

  await controller.create({ baseUrl: '/exports' }, response, (error) => { throw error; });

  assert.equal(response.statusCode, 202);
  assert.deepEqual(response.body, {
    id: 'export-123',
    status_url: '/exports/export-123',
  });
});

test('export status endpoint maps every stored state to the public response', async () => {
  const id = '5222bf90-4e7f-48ec-bd3f-a69d15990cd8';
  const base = { id, filterKey: 'a'.repeat(64), createdAt: new Date().toISOString() };
  const cases = [
    [{ ...base, status: 'waiting', attempts: 0 }, { id, status: 'waiting' }],
    [{ ...base, status: 'active', attempts: 1, progress: 45, rowsWritten: 500 },
      { id, status: 'active', progress: 45 }],
    [{ ...base, status: 'completed', attempts: 1, rowCount: 720 },
      { id, status: 'completed', row_count: 720 }],
    [{ ...base, status: 'failed', attempts: 3, lastError: 'Solr is unavailable.' },
      { id, status: 'failed', error: 'Solr is unavailable.' }],
  ];

  for (const [record, expected] of cases) {
    const service = new ExportService({
      store: { get: async () => record },
      publisher: {},
      exportsDirectory: '/tmp/exports',
    });
    assert.deepEqual(await service.getStatus({ id }), expected);
  }
});

test('export status returns 404 for an unknown id and validates the path id', async () => {
  const id = '5222bf90-4e7f-48ec-bd3f-a69d15990cd8';
  const service = new ExportService({
    store: { get: async () => null },
    publisher: {},
    exportsDirectory: '/tmp/exports',
  });
  await assert.rejects(service.getStatus({ id }), (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 404);
    assert.equal(error.code, ErrorCode.EXPORT_NOT_FOUND);
    return true;
  });

  let validationError;
  await new Promise((resolve) => {
    validateParams(exportIdSchema)({ params: { id: 'not-a-uuid' } }, createResponse(), (error) => {
      validationError = error;
      resolve();
    });
  });
  assert.equal(validationError.status, 400);
  assert.equal(validationError.field, 'id');
});

test('file endpoint allows only completed exports and sends the CSV as an attachment', async () => {
  const id = '5222bf90-4e7f-48ec-bd3f-a69d15990cd8';
  const directory = await mkdtemp(join(tmpdir(), 'export-download-'));
  const fileName = `${id}-export.csv`;
  const filePath = join(directory, fileName);
  await writeFile(filePath, 'id,title\r\n1,Car\r\n', 'utf8');

  try {
    const waiting = {
      id,
      filterKey: 'a'.repeat(64),
      createdAt: new Date().toISOString(),
      status: 'waiting',
      attempts: 0,
    };
    const waitingService = new ExportService({
      store: { get: async () => waiting },
      publisher: {},
      exportsDirectory: directory,
    });
    await assert.rejects(waitingService.getDownload({ id }), (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, ErrorCode.EXPORT_NOT_READY);
      return true;
    });

    const completed = {
      ...waiting,
      status: 'completed',
      attempts: 1,
      rowCount: 1,
    };
    const service = new ExportService({
      store: { get: async () => completed },
      publisher: {},
      exportsDirectory: directory,
    });
    const controller = new ExportsController(service);
    const response = createResponse();
    response.locals.validatedParams = id;
    response.download = (path, name, callback) => {
      response.sentFile = { path, name };
      callback();
      return response;
    };
    await controller.download({}, response, (error) => { throw error; });
    assert.deepEqual(response.sentFile, { path: filePath, name: fileName });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('export Solr URL reuses listing filters and uses a stable cursor sort', () => {
  const builder = new SolrQueryBuilder('http://solr.test/solr');
  const input = {
    country: 'jo',
    category: 'CarsForSale',
    title: 'Toyota (Corolla)',
    year_from: '2018',
    year_to: '2024',
    price_from: '5000',
    has_images: 'true',
    city: 'Amman',
    lang: 'en',
  };
  const filters = normalizeListingFilters(exportRequestSchema.parse(input));
  const listing = builder.buildListingsUrl({
    query: createListingsQuery(input),
    nowSeconds: 1_800_000_000,
  });
  const exportPage = builder.buildExportPageUrl({
    filters,
    nowSeconds: 1_800_000_000,
    cursorMark: 'cursor-1',
    rows: 500,
  });

  assert.deepEqual(exportPage.searchParams.getAll('fq'), listing.searchParams.getAll('fq'));
  assert.equal(exportPage.searchParams.get('rows'), '500');
  assert.equal(exportPage.searchParams.get('cursorMark'), 'cursor-1');
  assert.equal(exportPage.searchParams.get('start'), null);
  assert.equal(exportPage.searchParams.get('sort'), 'record_posted_time_i desc,id desc');
});

test('Solr export page maps listing documents and returns the next cursor mark', async () => {
  let requestedUrl;
  const solr = new SolrService({
    queryBuilder: new SolrQueryBuilder('http://solr.test/solr'),
    timeoutMs: 100,
    fetchImpl: async (url) => {
      requestedUrl = new URL(url);
      return {
        ok: true,
        json: async () => ({
          response: {
            numFound: 1,
            docs: [{
              post_id: 21,
              title_t: 'Car for sale',
              price_d: 12000,
              price_currency_code_s: 'JOD',
              city_name_s: 'عمّان',
              city_name_en_s: 'Amman',
              image_uri_s: 'cars/car 1',
              image_count_i: 2,
            }],
          },
          nextCursorMark: 'cursor-next',
        }),
      };
    },
  });
  const filters = normalizeListingFilters(exportRequestSchema.parse({
    country: 'jo', category: 'CarsForSale', lang: 'en',
  }));
  const result = await solr.exportPage({
    filters,
    nowSeconds: 1_800_000_000,
    cursorMark: '*',
    rows: 500,
  });

  assert.equal(requestedUrl.searchParams.get('cursorMark'), '*');
  assert.equal(result.nextCursorMark, 'cursor-next');
  assert.equal(result.total, 1);
  assert.deepEqual(result.items[0], {
    id: 21,
    title: 'Car for sale',
    price: 12000,
    currency: 'JOD',
    city: 'Amman',
    image: 'https://arbokv2-images.sooqdev1.com/previews/640x480/cars/car%201.webp',
    image_count: 2,
  });
});

test('CSV row mapping quotes fields and neutralizes spreadsheet formulas', () => {
  const row = mapListingToCsvRow({
    id: 21,
    title: '=IMPORT("bad")',
    price: null,
    currency: 'JOD',
    city: 'Amman, East',
    image: '',
    image_count: 0,
  });
  assert.equal(row, '21,"\'=IMPORT(""bad"")",,JOD,"Amman, East",,0\r\n');
});

test('CSV writer keeps partial output temporary and renames only after completion', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'csv-writer-'));
  const id = '5222bf90-4e7f-48ec-bd3f-a69d15990cd8';
  const writer = new CsvFileWriter(directory, id);
  try {
    await writer.start();
    await writer.append([{
      id: 21,
      title: 'Car',
      price: 12000,
      currency: 'JOD',
      city: 'Amman',
      image: '',
      image_count: 0,
    }]);
    assert.equal((await readdir(directory)).some((name) => name.endsWith('.tmp')), true);
    await assert.rejects(readFile(writer.finalPath));

    await writer.complete();
    assert.equal(await readFile(writer.finalPath, 'utf8'),
      'id,title,price,currency,city,image,image_count\r\n21,Car,12000,JOD,Amman,,0\r\n');
    assert.deepEqual(await readdir(directory), [writer.fileName]);
  } finally {
    await writer.discard();
    await rm(directory, { recursive: true, force: true });
  }
});

test('CSV export pages through Solr and rejects more than 10,000 rows', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'csv-export-'));
  const id = '5222bf90-4e7f-48ec-bd3f-a69d15990cd8';
  const filters = exportRequestSchema.parse({ country: 'jo', category: 'CarsForSale' });
  const rows = Array.from({ length: 501 }, (_, index) => ({
    id: index + 1,
    title: `Listing ${index + 1}`,
    price: null,
    currency: '',
    city: '',
    image: '',
    image_count: 0,
  }));
  const pageRequests = [];
  const solr = {
    exportPage: async (request) => {
      pageRequests.push(request);
      if (request.cursorMark === '*') {
        return { total: 501, items: rows.slice(0, 500), nextCursorMark: 'cursor-1' };
      }
      return { total: 501, items: rows.slice(500), nextCursorMark: 'cursor-1' };
    },
  };
  const service = new CsvExportService(solr, directory);

  try {
    const progress = [];
    const count = await service.writeExport({
      id,
      filters,
      onPageWritten: async (update) => { progress.push(update); },
    });
    assert.equal(count, 501);
    assert.deepEqual(pageRequests.map((request) => request.cursorMark), ['*', 'cursor-1']);
    assert.deepEqual(pageRequests.map((request) => request.rows), [500, 500]);
    assert.deepEqual(progress.map((update) => update.rowsWritten), [500, 501]);
    const csv = await readFile(join(directory, `${id}-export.csv`), 'utf8');
    assert.equal(csv.trimEnd().split('\r\n').length, 502);

    const tooManyRows = new CsvExportService({
      exportPage: async () => ({ total: 10_001, items: [], nextCursorMark: '*' }),
    }, directory);
    await assert.rejects(tooManyRows.writeExport({
      id: '4cc2bf90-4e7f-48ec-bd3f-a69d15990cd8',
      filters,
      onPageWritten: async () => {},
    }), ExportRowLimitError);
    await assert.rejects(readFile(join(directory, '4cc2bf90-4e7f-48ec-bd3f-a69d15990cd8-export.csv')));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('CSV export creates a header-only file for zero matches', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'csv-empty-export-'));
  const id = '5222bf90-4e7f-48ec-bd3f-a69d15990cd8';
  const service = new CsvExportService({
    exportPage: async () => ({ total: 0, items: [], nextCursorMark: '*' }),
  }, directory);

  try {
    const count = await service.writeExport({
      id,
      filters: exportRequestSchema.parse({ country: 'jo', category: 'CarsForSale' }),
      onPageWritten: async () => {},
    });
    assert.equal(count, 0);
    assert.equal(await readFile(join(directory, `${id}-export.csv`), 'utf8'),
      'id,title,price,currency,city,image,image_count\r\n');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('CSV export discards temporary output when Solr count changes between pages', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'csv-changing-export-'));
  const id = '5222bf90-4e7f-48ec-bd3f-a69d15990cd8';
  let calls = 0;
  const service = new CsvExportService({
    exportPage: async () => {
      calls += 1;
      return calls === 1
        ? { total: 2, items: [], nextCursorMark: 'next' }
        : { total: 3, items: [], nextCursorMark: 'next' };
    },
  }, directory);

  try {
    await assert.rejects(service.writeExport({
      id,
      filters: exportRequestSchema.parse({ country: 'jo', category: 'CarsForSale' }),
      onPageWritten: async () => {},
    }), (error) => error instanceof AppError && error.status === 502);
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('export job processor saves progress and completes only after CSV generation', async () => {
  const id = '5222bf90-4e7f-48ec-bd3f-a69d15990cd8';
  const message = exportMessageSchema.parse({
    id,
    filters: { country: 'jo', category: 'CarsForSale' },
  });
  const saved = [];
  let writeCalls = 0;
  const processor = new ExportJobProcessor({
    store: {
      get: async () => null,
      save: async (record) => { saved.push(record); },
    },
    csvExportService: {
      writeExport: async (input) => {
        writeCalls += 1;
        await input.onPageWritten({ rowsWritten: 1, totalRows: 2 });
        return 2;
      },
    },
  });
  const signal = new AbortController().signal;

  assert.equal(await processor.process({ message, attempt: 1, signal }), 'completed');
  assert.deepEqual(saved.map((record) => record.status), ['active', 'active', 'completed']);
  assert.equal(saved[1].progress, 50);
  assert.equal(saved[2].rowCount, 2);

  const completedProcessor = new ExportJobProcessor({
    store: {
      get: async () => saved[2],
      save: async () => { throw new Error('completed work must not be saved again'); },
    },
    csvExportService: {
      writeExport: async () => { throw new Error('completed work must not run again'); },
    },
  });
  assert.equal(await completedProcessor.process({ message, attempt: 2, signal }), 'already_completed');
  assert.equal(writeCalls, 1);
});

test('run consumer acks success and rejects malformed or retryable messages correctly', async () => {
  const message = exportMessageSchema.parse({
    id: '5222bf90-4e7f-48ec-bd3f-a69d15990cd8',
    filters: { country: 'jo', category: 'CarsForSale' },
  });
  let attemptSeen;
  const consumer = new ExportsRunConsumer({
    process: async (input) => { attemptSeen = input.attempt; return 'completed'; },
  });
  const channel = createSettlementChannel();
  const signal = new AbortController().signal;

  await consumer.handle({
    message: createBrokerMessage(message, { 'x-delivery-count': 2 }),
    channel,
    signal,
  });
  assert.equal(attemptSeen, 3);
  assert.equal(channel.acknowledgements.length, 1);
  assert.equal(channel.rejections.length, 0);

  const malformedChannel = createSettlementChannel();
  await consumer.handle({
    message: createBrokerMessage('{bad json'),
    channel: malformedChannel,
    signal,
  });
  assert.equal(malformedChannel.rejections[0].requeue, false);

  const retryConsumer = new ExportsRunConsumer({
    process: async () => { throw new Error('temporary Solr failure'); },
  });
  const retryChannel = createSettlementChannel();
  const originalError = console.error;
  console.error = () => {};
  try {
    await retryConsumer.handle({
      message: createBrokerMessage(message),
      channel: retryChannel,
      signal,
    });
  } finally {
    console.error = originalError;
  }
  assert.equal(retryChannel.acknowledgements.length, 0);
  assert.equal(retryChannel.rejections[0].requeue, true);
});

test('run consumer sends permanent row-limit failures to the failed queue', async () => {
  const message = exportMessageSchema.parse({
    id: '5222bf90-4e7f-48ec-bd3f-a69d15990cd8',
    filters: { country: 'jo', category: 'CarsForSale' },
  });
  const consumer = new ExportsRunConsumer({
    process: async () => { throw new ExportRowLimitError(10_001); },
  });
  const channel = createSettlementChannel();
  const originalError = console.error;
  console.error = () => {};
  try {
    await consumer.handle({
      message: createBrokerMessage(message),
      channel,
      signal: new AbortController().signal,
    });
  } finally {
    console.error = originalError;
  }
  assert.equal(channel.rejections[0].requeue, false);
});

test('failed consumer records the stored error before acknowledging', async () => {
  const id = '5222bf90-4e7f-48ec-bd3f-a69d15990cd8';
  const filters = exportRequestSchema.parse({ country: 'jo', category: 'CarsForSale' });
  const activeRecord = {
    id,
    filterKey: createExportFilterKey(filters),
    createdAt: new Date().toISOString(),
    status: 'active',
    attempts: 3,
    progress: 50,
    rowsWritten: 500,
    lastError: 'The search service is temporarily unavailable. Please try again.',
  };
  let savedRecord;
  const consumer = new ExportsFailedConsumer({
    get: async () => activeRecord,
    save: async (record) => { savedRecord = record; },
  });
  const channel = createSettlementChannel();

  await consumer.handle({
    message: createBrokerMessage({ id, filters }),
    channel,
  });
  assert.equal(savedRecord.status, 'failed');
  assert.equal(savedRecord.attempts, 3);
  assert.equal(savedRecord.lastError, activeRecord.lastError);
  assert.equal(channel.acknowledgements.length, 1);
});

test('worker runtime cancels consumers, aborts active exports, then closes RabbitMQ', async () => {
  const events = [];
  const callbacks = {};
  const makeChannel = (name) => ({
    prefetch: async (count) => { events.push(`${name}:prefetch:${count}`); },
    consume: async (queue, callback) => {
      callbacks[name] = callback;
      return { consumerTag: `${name}-tag` };
    },
    cancel: async (tag) => { events.push(`${name}:cancel:${tag}`); },
    close: async () => { events.push(`${name}:close`); },
  });
  const runChannel = makeChannel('run');
  const failedChannel = makeChannel('failed');
  const runtime = new ExportWorkerRuntime({
    runChannel,
    failedChannel,
    topologyChannel: { close: async () => { events.push('topology:close'); } },
    connection: { close: async () => { events.push('connection:close'); } },
    runConsumer: {
      handle: ({ signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => { events.push('run:aborted'); resolve(); }, { once: true });
      }),
    },
    failedConsumer: { handle: async () => {} },
  });

  await runtime.start();
  assert.ok(events.includes('run:prefetch:2'));
  callbacks.run(createBrokerMessage({ id: 'job' }));
  await runtime.shutdown();

  assert.ok(events.indexOf('run:cancel:run-tag') < events.indexOf('run:aborted'));
  assert.ok(events.indexOf('run:aborted') < events.indexOf('run:close'));
  assert.ok(events.indexOf('run:close') < events.indexOf('connection:close'));
});

test('shutdown abort leaves a partial CSV temporary and the delivery unsettled', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worker-abort-export-'));
  const id = '5222bf90-4e7f-48ec-bd3f-a69d15990cd8';
  const filters = exportRequestSchema.parse({ country: 'jo', category: 'CarsForSale' });
  const message = exportMessageSchema.parse({ id, filters });
  const saved = [];
  let secondPageStarted;
  const waitingForSecondPage = new Promise((resolve) => { secondPageStarted = resolve; });
  let fetchCount = 0;
  const solr = new SolrService({
    queryBuilder: new SolrQueryBuilder('http://solr.test/solr'),
    timeoutMs: 1000,
    fetchImpl: async (_url, options) => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return {
          ok: true,
          json: async () => ({
            response: {
              numFound: 501,
              docs: Array.from({ length: 500 }, (_, index) => ({
                post_id: index + 1,
                title_t: `Listing ${index + 1}`,
                image_count_i: 0,
              })),
            },
            nextCursorMark: 'cursor-1',
          }),
        };
      }

      secondPageStarted();
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('fetch aborted')), { once: true });
      });
    },
  });
  const processor = new ExportJobProcessor({
    store: {
      get: async () => null,
      save: async (record) => { saved.push(record); },
    },
    csvExportService: new CsvExportService(solr, directory),
  });
  const consumer = new ExportsRunConsumer(processor);
  const channel = createSettlementChannel();
  const abortController = new AbortController();

  try {
    const handling = consumer.handle({
      message: createBrokerMessage(message),
      channel,
      signal: abortController.signal,
    });
    await waitingForSecondPage;
    abortController.abort(new Error('Worker is shutting down.'));
    await handling;

    assert.deepEqual(channel.acknowledgements, []);
    assert.deepEqual(channel.rejections, []);
    assert.equal(saved.some((record) => record.status === 'completed' || record.status === 'failed'), false);
    assert.deepEqual(await readdir(directory), []);
  } finally {
    abortController.abort();
    await rm(directory, { recursive: true, force: true });
  }
});

test('builds Solr listing and localized city URLs using city-specific fields only', () => {
  const builder = new SolrQueryBuilder('http://solr.test/solr');
  const query = createListingsQuery({
    lang: 'en',
    title: 'Toyota (Corolla)',
    city: 'Amman',
    year_from: '2018',
    year_to: '2024',
    price_from: '5000',
    has_images: 'true',
  });
  const url = builder.buildListingsUrl({ query, nowSeconds: 1_800_000_000 });

  assert.equal(url.pathname, '/solr/country12/select');
  assert.equal(url.searchParams.get('start'), '0');
  assert.equal(url.searchParams.get('rows'), '20');
  assert.equal(url.searchParams.get('sort'), 'record_posted_time_i desc,id desc');
  assert.ok(url.searchParams.getAll('fq').includes('title_t:"Toyota \\(Corolla\\)"'));
  assert.ok(url.searchParams.getAll('fq').includes('city_name_en_s:"Amman"'));
  assert.ok(url.searchParams.getAll('fq').includes('cp_Car_Year_value_i:[2018 TO 2024]'));
  assert.ok(url.searchParams.getAll('fq').includes('image_count_i:[1 TO *]'));
  assert.ok(!url.searchParams.getAll('fq').includes('city_name_s:"Amman"'));

  const cityUrl = builder.buildCitiesUrl({
    query: { country: 'jo', countryCore: 'country12', category: 'CarsForSale', lang: 'ar' },
    nowSeconds: 1_800_000_000,
  });
  assert.equal(cityUrl.searchParams.get('facet.field'), 'city_name_s');
  assert.equal(cityUrl.searchParams.get('rows'), '0');
});

test('Solr service maps listing responses and treats zero matches as a successful result', async () => {
  let requestedUrl;
  const solr = new SolrService({
    queryBuilder: new SolrQueryBuilder('http://solr.test/solr'),
    timeoutMs: 100,
    fetchImpl: async (url) => {
      requestedUrl = new URL(url);
      return {
        ok: true,
        json: async () => ({
          response: {
            numFound: 1,
            docs: [{
              post_id: 21,
              title_t: 'Car for sale',
              price_d: 12000,
              price_currency_code_s: 'JOD',
              city_name_s: 'عمّان',
              city_name_en_s: 'Amman',
              image_uri_s: 'cars/car 1',
              image_count_i: 2,
            }],
          },
        }),
      };
    },
  });

  const result = await solr.search(createListingsQuery({ lang: 'en' }));
  assert.equal(requestedUrl.searchParams.get('fl').includes('city_name_en_s'), true);
  assert.deepEqual(result.items[0], {
    id: 21,
    title: 'Car for sale',
    price: 12000,
    currency: 'JOD',
    city: 'Amman',
    image: 'https://arbokv2-images.sooqdev1.com/previews/640x480/cars/car%201.webp',
    image_count: 2,
  });

  const emptySolr = new SolrService({
    queryBuilder: new SolrQueryBuilder('http://solr.test/solr'),
    timeoutMs: 100,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ response: { numFound: 0, docs: [] } }),
    }),
  });
  assert.deepEqual(await emptySolr.search(createListingsQuery()), { total: 0, items: [] });
});

test('maps Solr error replies, network failures, and timeouts to distinct statuses', async () => {
  const query = createListingsQuery();
  const builder = new SolrQueryBuilder('http://solr.test/solr');
  const cases = [
    [async () => { throw new Error('connection refused'); }, 503, ErrorCode.SOLR_UNAVAILABLE],
    [async () => { const error = new Error('timed out'); error.name = 'TimeoutError'; throw error; }, 504, ErrorCode.SOLR_TIMEOUT],
    [async () => ({ ok: false, status: 500 }), 502, ErrorCode.SOLR_ERROR],
  ];

  for (const [fetchImpl, status, code] of cases) {
    const solr = new SolrService({ queryBuilder: builder, timeoutMs: 100, fetchImpl });
    await assert.rejects(solr.search(query), (error) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.status, status);
      assert.equal(error.code, code);
      return true;
    });
  }

  const solrWithErrorBody = new SolrService({
    queryBuilder: builder,
    timeoutMs: 100,
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      text: async () => '{"error":{"msg":"cursorMark sort must include uniqueKey"}}',
    }),
  });
  await assert.rejects(solrWithErrorBody.exportPage({
    filters: normalizeListingFilters(exportRequestSchema.parse({
      country: 'jo', category: 'CarsForSale',
    })),
    nowSeconds: 1_800_000_000,
    cursorMark: '*',
    rows: 500,
  }), (error) => {
    assert.equal(error.status, 502);
    assert.match(error.cause.message, /cursorMark sort must include uniqueKey/);
    return true;
  });
});

test('controllers preserve city options and return an empty successful search', async () => {
  const gateway = {
    search: async () => ({ total: 0, items: [] }),
    listCities: async (query) => [query.lang === 'en' ? 'Amman' : 'عمّان'],
  };
  const controller = new ListingsController(new ListingsService(gateway));
  const searchResponse = createResponse();
  searchResponse.locals.validatedQuery = createListingsQuery();
  await controller.search({}, searchResponse, (error) => { throw error; });
  assert.equal(searchResponse.statusCode, 200);
  assert.deepEqual(searchResponse.body, {
    items: [],
    meta: { page: 1, per_page: 20, total: 0, total_pages: 0, has_next: false },
  });

  const cityResponse = createResponse();
  cityResponse.locals.validatedQuery = {
    country: 'jo', countryCore: 'country12', category: 'CarsForSale', lang: 'en',
  };
  await controller.cities({}, cityResponse, (error) => { throw error; });
  assert.deepEqual(cityResponse.body, { cities: ['Amman'] });
});

test('central error middleware returns safe codes and unknown routes use 404', async () => {
  const invalidInput = new AppError({
    status: 400,
    code: ErrorCode.INVALID_INPUT,
    publicMessage: 'Year must be between 1900 and 2100.',
    field: 'year_from',
  });
  const response = handleError(invalidInput);
  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.body, {
    error: {
      code: ErrorCode.INVALID_INPUT,
      message: 'Year must be between 1900 and 2100.',
      field: 'year_from',
    },
  });

  let notFoundError;
  notFoundHandler({ method: 'GET', path: '/missing' }, {}, (error) => {
    notFoundError = error;
  });
  assert.equal(notFoundError.status, 404);
  assert.equal(handleError(notFoundError, '/missing').statusCode, 404);

  const malformedJson = new SyntaxError('Unexpected token');
  malformedJson.type = 'entity.parse.failed';
  const malformedResponse = handleError(malformedJson, '/exports');
  assert.equal(malformedResponse.statusCode, 400);
  assert.deepEqual(malformedResponse.body, {
    error: {
      code: ErrorCode.INVALID_INPUT,
      message: 'The request body must contain valid JSON.',
    },
  });

  const listingController = new ListingController({ getById: async () => null });
  const listingResponse = createResponse();
  listingResponse.locals.validatedParams = 12;
  await assert.rejects(
    listingController.getById({}, listingResponse, (error) => { throw error; }),
    (error) => error.status === 404 && error.code === ErrorCode.LISTING_NOT_FOUND,
  );
});

test('paging metadata supports zero results', () => {
  assert.deepEqual(getPagingMeta({ page: 1, perPage: 20, total: 0 }), {
    page: 1,
    per_page: 20,
    total: 0,
    total_pages: 0,
    has_next: false,
  });
});
