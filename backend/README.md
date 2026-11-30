# Listing lookup API

This service exposes read-only APIs for retrieving an OpenSooq listing by ID from MySQL and browsing listings from Solr. MySQL queries are parameterized, while Solr requests are constrained by configured country, category, duplicate, and expiry filters. The MySQL listing-by-ID endpoint caches successful responses in Memcached for one hour.

## Prerequisites

- Node.js 18.17 or newer
- MySQL access with a read-only account for the OpenSooq database
- A reachable Memcached server
- Docker Compose for RabbitMQ
- npm

## Configure the environment

From the `backend/` directory, copy the example file and fill in the values supplied for your environment:

```bash
cp .env.example .env
```

| Variable | Purpose | Default |
| --- | --- | --- |
| `DB_HOST` | MySQL server hostname | Required |
| `DB_PORT` | MySQL server port | `3306` |
| `DB_USER` | Read-only MySQL username | Required |
| `DB_PASSWORD` | MySQL password | Empty |
| `DB_NAME` | Database name | Required |
| `OS_PASSWORD_SALT` | Existing OpenSooq password salt used before MD5 | Required |
| `MEMCACHED_HOST` | Memcached hostname | `localhost` |
| `MEMCACHED_PORT` | Memcached port | `11211` |
| `PORT` | HTTP port for the API | `3001` |
| `FRONTEND_ORIGIN` | Browser origin allowed to call the API | `http://localhost:5173` |
| `SOLR_URL` | Base Solr URL, up to but not including the collection/core name | Required |
| `SOLR_TIMEOUT_MS` | Maximum time to wait for Solr | `3000` |
| `RABBITMQ_URL` | RabbitMQ connection used by the API and export worker | `amqp://localhost:5672` |
| `JWT_SECRET` | Hexadecimal key used to sign access tokens (at least 64 characters) | Required |
| `JWT_ISSUER` | Issuer claim for access tokens | Required |
| `JWT_AUDIENCE` | Audience claim for access tokens | Required |

Keep `.env` private; do not commit database credentials. Use a database account that has only `SELECT` permission.
Keep `OS_PASSWORD_SALT` private and set it in the environment. Do not commit its value.
Replace the example `JWT_SECRET` with a random key, for example `openssl rand -hex 32`.

### Authentication endpoints

`POST /auth/login` accepts a verified member phone number and password. Phone normalization accepts Arabic or English digits, spaces, dashes, brackets, and a leading `+` or `00`. A successful response contains a 15-minute access token and a seven-day refresh token. Login failures return the same generic `401` response. Login allows five failed attempts per IP in a Memcached fixed window that expires 15 minutes after the first failure; the next attempt receives `429`. A successful login clears that IP's failure counter. The counter key contains a SHA-256 hash of the IP rather than the raw IP. Behind a reverse proxy, configure Express to trust only the actual proxy hops so `request.ip` identifies clients correctly; the app does not enable proxy trust by default.

The fixed-window limiter can allow bursts on both sides of a window boundary. Use a rolling-window limiter if the policy must strictly cap every rolling 15-minute interval.

OpenSooq password checks compute the lowercase MD5 hex digest of `OS_PASSWORD_SALT + password`, then compare that digest with the bcrypt value in `members.M_passw`. PHP `$2y$` hashes are normalized for bcryptjs. A legacy 32-character lowercase MD5 value is compared directly using a timing-safe comparison. Any password writer must produce this same format.

```bash
# Login
curl -i -X POST http://localhost:3001/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"phone":"+962 79 123 4567","password":"your-password"}'

# Refresh: use the refresh_token returned by login; save both newly returned tokens
curl -i -X POST http://localhost:3001/auth/refresh \
  -H 'Content-Type: application/json' \
  -d '{"refresh_token":"<refresh-token>"}'

# Logout: revokes the refresh token and returns 204 with no response body
curl -i -X POST http://localhost:3001/auth/logout \
  -H 'Content-Type: application/json' \
  -d '{"refresh_token":"<refresh-token>"}'

# Authenticated member profile
curl -i http://localhost:3001/me \
  -H 'Authorization: Bearer <access-token>'

# The authenticated member's newest listings (20 per page)
curl -i 'http://localhost:3001/me/listings?page=1' \
  -H 'Authorization: Bearer <access-token>'
```

`GET /me/listings?page=1` requires a Bearer access token. It uses the member ID from the token to query the configured Solr `country12` core, returns 20 newest listings per page, and requests only the approved listing fields.

`POST /auth/refresh` checks that the member still has `members.active = 1`; an inactive member's refresh token is consumed and rejected with `401`. The access JWT is stateless, so deactivation or logout does not revoke an already-issued access token, which remains valid until its 15-minute expiration. The service stores only the SHA-256 hash of each refresh token in Memcached. Refresh rotation consumes the old entry with Memcached's atomic delete result, so concurrent refresh requests cannot both rotate the same entry. Missing entries (including revoked, expired, evicted, or lost after a Memcached restart) are rejected; clients must log in again. Memcached is not durable, so it cannot provide persistent token records across cache loss.

Invalid or expired refresh tokens return `401` with `{ "error": "invalid_refresh_token" }`. Login throttling returns `429` with `{ "error": "too_many_attempts" }`. Authentication failures return `401` with `{ "error": "invalid_token" }` and `WWW-Authenticate: Bearer`.

## Install and run locally

Start MySQL access, Memcached, and Solr. Start RabbitMQ, then run the API:

```bash
npm install
docker compose up -d rabbitmq
npm run build
npm start
```

The API listens on `http://localhost:3001` by default. Check it with a real listing ID:

```bash
curl -i http://localhost:3001/api/listing/12345
```

Replace `12345` with an ID that exists in the configured database. The endpoint is `GET /api/listing/:id`.

Run the export worker in a second terminal:

```bash
npm run worker
```

The API and worker load the same `.env` file and need the same `RABBITMQ_URL`, `SOLR_URL`, and Memcached settings. `npm run worker` builds the TypeScript and starts `dist/worker.js` as a separate process.

### Asynchronous CSV exports

`POST /exports` requires a Bearer access token and accepts a JSON body using the same country, category, and filter parameters as `GET /listings`. For example:

```bash
curl -i -X POST http://localhost:3001/exports \
  -H 'Authorization: Bearer <access-token>' \
  -H 'Content-Type: application/json' \
  -d '{"country":"jo","category":"CarsForSale","year_from":"2018"}'
```

The API returns `202` with an `id` and `status_url`. It first records a waiting status and reserves the normalized filter key in Memcached, then publishes a persistent job and waits for the RabbitMQ publisher confirm. Duplicate filters are scoped to the authenticated member. The export's `member_id` is retained through worker status updates.

Poll the returned status URL and download the file using the same member's token. Only the owner can retrieve status or download the file; another member receives `404`.

```bash
# Status
curl -i http://localhost:3001/exports/<export-id> \
  -H 'Authorization: Bearer <access-token>'

# Download after the status becomes completed
curl -i -o export.csv http://localhost:3001/exports/<export-id>/file \
  -H 'Authorization: Bearer <access-token>'

# Admin-only list of exports (includes member_id)
curl -i http://localhost:3001/admin/exports \
  -H 'Authorization: Bearer <admin-access-token>'
```

The status response is `waiting`, `active` with a progress percentage, `completed` with `row_count`, or `failed` with a safe error message. File retrieval returns `409` while processing and `404` for an unknown ID or missing completed file. `/admin/exports` requires the `admin` role; a signed-in non-admin gets `403`.

The worker pages Solr with 500 rows per request and caps an export at 10,000 rows. It writes files under `data/exports/` using a temporary file and renames the file only after completion. The worker consumes two run messages concurrently. Solr failures are retried by the configured quorum queue; malformed requests and permanent row-limit failures go directly to `exports.failed`. RabbitMQ management is available at `http://localhost:15672` with the default local `guest` / `guest` credentials.

For a focused manual check, submit the same request twice while it is waiting or active and confirm the IDs match and only one job is queued. In the management UI, observe a run message move from ready to unacknowledged while the worker processes it. To inspect retries, temporarily configure the worker to use an unreachable `SOLR_URL`, submit an export, and observe the delayed deliveries and eventual `exports.failed` message. The configured delivery limit of two failed redeliveries is intended to allow three total attempts; confirm that count and delays in the UI. To check redelivery on shutdown, interrupt the worker during a multi-page export, restart it, and confirm it completes while no partial CSV is downloadable.

Export status lives in Memcached, so a Memcached restart or eviction can remove tracking records. CSV files are local to the worker host and are not shared automatically across multiple worker hosts.

## Request flow

For `GET /listings`, `routes/listings.routes.ts` connects the URL to query-validation middleware and `ListingsController`. The middleware parses the raw query strings with the Zod schema and places its typed output in `response.locals`; invalid values become `AppError` before a service is called.

The controller calls `ListingsService`, which asks its injected `ListingsGateway` for results and builds paging metadata. At startup the gateway is a `SolrService`; it uses `SolrQueryBuilder` to build the request, calls Solr with Node's `fetch` and a timeout, checks the response, maps Solr documents to listing items, and returns that app-level result. The controller sends the success response.

The `/listings/cities` route follows the same path and uses Solr's city facet to populate the localized city dropdown. Only the city filter and returned city name use language-specific fields: `city_name_s` for Arabic and `city_name_en_s` for English. For `/api/listing/:id`, validation and HTTP handling use the same route/controller/error structure while `ListingService` keeps the existing parameterized SQL and cache behavior.

Failures are thrown as `AppError` or converted to a generic internal error by `middleware/error-handler.ts`. That middleware logs only the HTTP status, safe error code, and method; it omits request URLs, request values, and raw error causes so credentials and tokens cannot leak through these logs.

### Solr listings endpoint

The Solr endpoint is `GET /listings`:

```text
GET http://localhost:3001/listings?country=jo&category=CarsForSale&page=1&per_page=20&lang=ar
```

`country` and `category` are required. The country code maps to a Solr core in [`src/config/countries.ts`](./src/config/countries.ts); currently `jo` maps to `country12`. `category` accepts letters, numbers, underscores, and hyphens. `page` defaults to `1`, `per_page` defaults to `20` and must be between `1` and `50`, and `lang` defaults to `ar` (`ar` or `en` are supported). `sort_by` accepts `record_posted_time_i` (the default) or `post_id`; `sort_order` accepts `asc` or `desc` (the default is `desc`). Sorting by posting time uses `post_id` as a unique tie-breaker in the same direction, so the selected direction also affects listings with matching timestamps. An optional `title` query parameter filters `title_t` by the entered phrase; it is limited to 200 characters and escaped before being sent to Solr. `has_images`, `has_reels`, `has_videos`, and `premium` are optional boolean toggles. Each accepts `true`, `false`, `1`, or `0` and defaults to `false`.

```bash
# Public search: no access token required
curl -i 'http://localhost:3001/listings?country=jo&category=CarsForSale&page=1&per_page=20&lang=en'

# Public city options: no access token required
curl -i 'http://localhost:3001/listings/cities?country=jo&category=CarsForSale&lang=en'
```

The request selects the country core and filters by the requested `tag_2_reporting_name_s`, `duplicate_i:0`, and `record_expiration_time_i` greater than or equal to the current Unix time. If `title` is supplied, the request adds a quoted, escaped `title_t` phrase filter. Toggle filters select listings with images, recent reels, recent videos, and premium status respectively. Reel and video freshness ranges use Unix seconds for the previous 24 hours. Results sort by the requested field and direction. When sorting by posting time, `post_id` is a unique tie-breaker in the same direction. The API's `meta.total` is Solr's `response.numFound` for the same filtered request. A page beyond `total_pages` returns HTTP 200 with an empty `items` array.

The response maps `post_id`, title, price/currency, the city name selected by `lang`, image URL, and image count. Zero matches return `200` with an empty `items` array. Solr error responses and invalid Solr data return `502`; unreachable Solr returns `503`; Solr request timeouts return `504`. These failures pass through the central error handler and do not terminate the Node.js process.

The localized city dropdown is populated by `GET /listings/cities?country=jo&category=CarsForSale&lang=en`. This endpoint returns city names from the `city_name_en_s` facet for English or `city_name_s` for Arabic. Its Solr facet request uses the same category, duplicate, and future-expiry filters as listing searches. Listing searches accept one selected localized `city` name and filter the matching city-name field; they do not accept city IDs.

### Solr query parameters and errors

- `400`: invalid or missing parameter; response has `error.code`, a user-facing `error.message`, and `error.field` when a single field caused the error.
- `404`: unknown route or listing ID was not found.
- `502`: Solr replied with an error or invalid data.
- `503`: Solr is unreachable.
- `504`: Solr timed out.
- `500`: unexpected server-side error.

The configured `SOLR_URL` is the Solr base URL, for example `http://localhost:8983/solr`; the service appends `<core>/select`. The service will not start if `SOLR_URL` is missing or is not an absolute HTTP(S) URL.

### Responses

- `200`: listing JSON, including an empty `items` array when there are no matches
- `400`: invalid query parameter or listing ID
- `404`: unknown route or listing does not exist
- `502`: Solr returned an error or invalid response data
- `503`: Solr could not be reached
- `504`: Solr did not respond before the configured timeout
- `500`: unexpected server-side error; internal details are logged but not sent to the user

## Database query and relationships

The SQL is kept in [`src/queries/listing.ts`](./src/queries/listing.ts). The basic listing query reads from `posts`, joining `cities` through `posts.cities_id = cities.id` and `neighborhood` through `posts.neighborhood_id = neighborhood.id`.

The custom-parameter query starts from `post_dynamic_attribute_value`, joins `post_dynamic_attribute_field` through `field_id`, and optionally joins `post_dynamic_attribute_option` through `field_option_id_1` and `unit` through `unit_id`. Both queries select named columns and bind the listing ID as a parameter; user input is not concatenated into SQL. All database queries are read-only `SELECT` statements.

The returned listing is assembled in [`src/services/listing.service.ts`](./src/services/listing.service.ts). Review the SQL against the schema available in your environment, since database column names can vary by version.

## Run in production

Set the environment variables in the production process manager or deployment platform and make sure MySQL and Memcached are reachable. Build TypeScript before pruning development dependencies:

```bash
npm ci
npm run build
npm prune --omit=dev
```

For example, with PM2:

```bash
pm2 start npm --name listing-api -- start
pm2 start npm --name listing-worker -- run worker
pm2 save
```

Configure the production frontend origin with `FRONTEND_ORIGIN`. Keep secrets in the process manager or hosting platform's secret store, not in source control. Configure the production web server or load balancer to expose the API over HTTPS and forward requests to the Node.js process.

## Tests

Run the unit and route tests with:

```bash
npm test
```

Supertest tests cover login success and generic failures, phone normalization, rate limiting, JWT validation and role checks, export ownership and admin authorization, refresh rotation and reuse rejection, logout, and logging safety. The suite also covers configuration, Solr filters, CSV generation, worker status transitions and central error responses. Tests use fake database/cache dependencies; login against the live development database and Memcached expiry/eviction behavior still need an environment-level check. RabbitMQ timing and broker redelivery should be checked with the management UI.
