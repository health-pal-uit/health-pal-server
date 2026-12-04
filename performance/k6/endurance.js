// Extended authenticated recognition tests. No diary writes; frozen model/policy.
import http from 'k6/http';
import exec from 'k6/execution';
import crypto from 'k6/crypto';
import encoding from 'k6/encoding';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { contractValidator } from './recognition-contract.js';

const test = __ENV.HP_TEST || 'stress';
const allProfiles = JSON.parse(open('./endurance-profiles.json'));
const workload = JSON.parse(open('./workload.json'));
const profile = allProfiles[test];
if (!['stress', 'spike', 'soak', 'engineering'].includes(test))
  throw new Error('Choose stress, spike or soak.');
const engineering = test === 'engineering';
const allowFixtures = __ENV.HP_ALLOW_FIXTURES === '1';
if (engineering && !allowFixtures) throw new Error('Engineering checks require fixture mode.');
const base = (__ENV.HP_BASE_URL || 'http://127.0.0.1:3001').replace(/\/$/, '');
if (!allowFixtures && !/^http:\/\/(127\.0\.0\.1|localhost):3001$/.test(base))
  throw new Error('These extended profiles are bounded to the local backend on port 3001.');
const runId = __ENV.HP_RUN_ID || `ext-${test}-${Date.now()}`;
if (!/^[A-Za-z0-9._-]{1,35}$/.test(runId))
  throw new Error('Use a safe run ID of at most 35 characters.');
let privateSettings = {};
try {
  const text = open(__ENV.HP_AUTH_FILE || './auth.local.env');
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line);
    if (m) privateSettings[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '');
  }
} catch (_) {
  /* Credentials may instead come from the process environment. */
}
const email = __ENV.HP_EMAIL || privateSettings.HP_EMAIL;
const password = __ENV.HP_PASSWORD || privateSettings.HP_PASSWORD;
const fixedToken = __ENV.HP_TOKEN || privateSettings.HP_TOKEN;
if (!(email && password) && !fixedToken)
  throw new Error('Supply private HP_EMAIL/HP_PASSWORD for automatic re-login.');
if (test === 'soak' && !(email && password))
  throw new Error(
    'A four-hour run requires renewable login credentials; a one-hour token is insufficient.',
  );
const release = workload.release;
const validResponse = contractValidator(release, 'P1', 'recognize', allowFixtures);
const images = workload.images.map((image) => {
  const bytes = open('./' + image.relative_path, 'b');
  if (crypto.sha256(bytes, 'hex') !== image.sha256)
    throw new Error('Fixture checksum mismatch: ' + image.id);
  return { ...image, bytes };
});
function seconds(value) {
  const m = /^(\d+)(s|m|h)$/.exec(value);
  if (!m) throw new Error('Invalid profile duration.');
  return Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2]];
}
const plannedSeconds = engineering
  ? 4
  : profile.stages
    ? profile.stages.reduce((n, s) => n + seconds(s.duration), 0)
    : seconds(profile.duration);
const scenario = engineering
  ? { executor: 'shared-iterations', vus: 1, iterations: 5, maxDuration: '20s' }
  : profile.stages
    ? {
        executor: 'ramping-vus',
        startVUs: profile.startVUs,
        stages: profile.stages.map(({ duration, target }) => ({ duration, target })),
        gracefulRampDown: '15s',
      }
    : { executor: 'constant-vus', vus: profile.vus, duration: profile.duration };
scenario.gracefulStop = '20s';

const requests = new Counter('hp_requests');
const httpFailure = new Rate('hp_http_failure');
const contractFailure = new Rate('hp_contract_failure');
const roundTrip = new Trend('hp_round_trip_ms', true);
const processing = new Trend('hp_ai_processing_ms', true);
const authFailure = new Rate('hp_auth_failure');
const authLogins = new Counter('hp_auth_logins');
const brightened = new Counter('hp_brightened_passes');
export const options = {
  scenarios: { recognition: scenario },
  setupTimeout: '90s',
  summaryTrendStats: ['count', 'med', 'p(95)', 'p(99)', 'max'],
  tags: { test, run_id: runId, policy: 'P1', evidence: allowFixtures ? 'fixture-only' : 'live' },
  thresholds: {
    hp_contract_failure: [{ threshold: 'rate==0', abortOnFail: true, delayAbortEval: '5s' }],
    hp_auth_failure: [{ threshold: 'rate==0', abortOnFail: true, delayAbortEval: '5s' }],
    hp_http_failure: [
      {
        threshold: `rate<${engineering ? 0.01 : profile.diagnostic_error_rate}`,
        abortOnFail: false,
      },
    ],
    hp_round_trip_ms: [`p(95)<${engineering ? 60000 : profile.diagnostic_p95_ms}`],
  },
};
function expiry(token) {
  try {
    return JSON.parse(encoding.b64decode(token.split('.')[1], 'rawurl', 's')).exp * 1000;
  } catch (_) {
    return allowFixtures ? Date.now() + 3600000 : 0;
  }
}
function login() {
  if (!(email && password)) {
    if (expiry(fixedToken) < Date.now() + 120000)
      exec.test.abort('Access token is expired or nearly expired.');
    authFailure.add(false);
    authLogins.add(0);
    return { token: fixedToken, expires: expiry(fixedToken) };
  }
  const response = http.post(base + '/auth/login', JSON.stringify({ email, password }), {
    headers: { 'Content-Type': 'application/json' },
    timeout: '20s',
    redirects: 0,
    tags: { name: 'POST /auth/login', phase: 'auth' },
    responseCallback: http.expectedStatuses(200, 201),
  });
  let token;
  try {
    token = response.json().data.token;
  } catch (_) {
    /* Never print auth bodies. */
  }
  const ok =
    [200, 201].includes(response.status) &&
    typeof token === 'string' &&
    expiry(token) > Date.now() + 120000;
  authFailure.add(!ok);
  if (!ok)
    exec.test.abort(`Login failed (HTTP ${response.status}); credentials/response not logged.`);
  authLogins.add(1);
  return { token, expires: expiry(token) };
}
function send(image, id, token, phase) {
  const start = Date.now();
  const response = http.post(
    base + '/food-vision/recognize',
    { file: http.file(image.bytes, image.filename, image.mime), policy: 'P1' },
    {
      headers: { Authorization: 'Bearer ' + token, 'X-Request-ID': id },
      timeout: '15s',
      redirects: 0,
      responseCallback: http.expectedStatuses(200),
      tags: { name: 'POST /food-vision/recognize', phase, image_id: image.id },
    },
  );
  let body;
  try {
    body = response.json();
  } catch (_) {
    /* Record only allowlisted fields below. */
  }
  return { response, body, start, end: Date.now(), valid: validResponse(response, body, id) };
}
export function setup() {
  const session = login();
  const profileResponse = http.get(base + '/users/me', {
    headers: { Authorization: 'Bearer ' + session.token },
    tags: { name: 'GET /users/me', phase: 'preflight' },
    timeout: '15s',
  });
  if (profileResponse.status !== 200) exec.test.abort('Normal authenticated profile probe failed.');
  if (__ENV.HP_WARMUP !== '0')
    for (let i = 0; i < images.length; i++) {
      const result = send(images[i], `hp-${runId}-w-${i}`, session.token, 'warmup');
      if (!result.valid)
        exec.test.abort(`Warm-up failed for ${images[i].id}, HTTP ${result.response.status}.`);
    }
  return session;
}
let session;
function stageName(elapsed) {
  if (engineering) return 'engineering';
  if (!profile.stages) return 'steady';
  let boundary = 0;
  for (const stage of profile.stages) {
    boundary += seconds(stage.duration);
    if (elapsed < boundary) return stage.label;
  }
  return 'recovery';
}
export default function (initialSession) {
  if (!session) session = { ...initialSession };
  if (Date.now() > session.expires - 120000) session = login();
  const elapsed = (Date.now() - exec.scenario.startTime) / 1000;
  const stage = stageName(elapsed);
  const iteration = exec.scenario.iterationInTest;
  const image = images[iteration % images.length];
  const requestId = `hp-${runId}-${__VU}-${iteration}`;
  const result = send(image, requestId, session.token, 'measured');
  const { response, body, valid, start, end } = result;
  const tags = { stage, image_id: image.id };
  requests.add(1, tags);
  httpFailure.add(response.status !== 200, tags);
  // HTTP errors are counted separately; this metric catches malformed HTTP 200s.
  contractFailure.add(response.status === 200 && !valid, tags);
  roundTrip.add(end - start, tags);
  if (valid) {
    processing.add(body.data.processing_ms, tags);
    brightened.add(body.data.brightened_inference_passes, tags);
  }
  check(
    response,
    {
      'measured HTTP 200': (r) => r.status === 200,
      'successful response contract': () => response.status !== 200 || valid,
    },
    tags,
  );
  console.log(
    'HP_SAMPLE ' +
      JSON.stringify({
        run_id: runId,
        test,
        request_id: requestId,
        iteration,
        vu: __VU,
        stage,
        image_id: image.id,
        start_ms: start,
        end_ms: end,
        elapsed_seconds: elapsed,
        http_status: response.status,
        contract_ok: valid,
        round_trip_ms: end - start,
        processing_ms: valid ? body.data.processing_ms : null,
        response_status: valid ? body.data.status : null,
        response_reason: valid ? body.data.reason : null,
        transport_error: response.error_code || null,
      }),
  );
  if (response.status === 401)
    exec.test.abort(
      'Unexpected HTTP 401 during measurement; do not count expired authentication as capacity failure.',
    );
  sleep(engineering ? 0 : profile.think_seconds);
}
export function handleSummary(data) {
  // k6 includes setup_data here; it contains the in-memory login session.
  // Persist only these public aggregate fields, never the whole data object.
  const publicMetrics = {
    options: data.options,
    state: data.state,
    metrics: data.metrics,
    root_group: data.root_group,
  };
  const report = {
    run_id: runId,
    test,
    scope: allProfiles.scope,
    planned_seconds: plannedSeconds,
    fixture_only: allowFixtures,
    interpretation: allProfiles.interpretation,
    release,
    metrics: publicMetrics,
  };
  const path = __ENV.HP_SUMMARY || './results/endurance-summary.json';
  return {
    stdout: `${test} ended; measured requests: ${data.metrics.hp_requests?.values.count || 0}. See saved report.\n`,
    [path]: JSON.stringify(report, null, 2),
  };
}
