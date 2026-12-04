# Recognition stress, spike and four-hour soak

**Same real local backend → AI path, frozen model, P1 policy and five existing photos.** These extend the short benchmark; they do not evaluate recognition accuracy or the entire application's capacity.

| Test   | Planned load                                     | Active duration | Purpose                                                                              |
| ------ | ------------------------------------------------ | --------------- | ------------------------------------------------------------------------------------ |
| Stress | Gradually 1 → 2 → 4 → 8 → 16 → 1 users           | 5m45s           | Observe heavier-load latency/errors and low-load recovery.                           |
| Spike  | 1 → 16 users in 1 second, 20-second peak, then 1 | 1m52s           | Observe a sudden burst and recovery.                                                 |
| Soak   | 1 user; 2-second pause after each response       | **4 hours**     | Observe sustained low-concurrency availability, latency and process resource trends. |

These are closed-loop users: slow responses reduce achieved request rate. Actual throughput and per-stage sample counts must be reported. The highest tested load is 16 users; it is not automatically the system's maximum capacity.

## Run it

Backend, AI and the verified Grafana/Loki stack must already be running. Install runner dependencies if needed: `python -m pip install psutil matplotlib`. k6 must be on PATH.

From `health-pal-server/performance/k6`, copy `auth.local.env.example` to `auth.local.env`, then privately fill **HP_EMAIL and HP_PASSWORD for a normal User account**. Do not commit or paste them into reports. A single access token cannot cover four hours; the test re-logins through the existing `/auth/login` endpoint before expiry. Login/preflight/warm-up calls are excluded from the custom recognition metrics.

```powershell
python run-endurance.py --auth-file auth.local.env --output results/extended
```

It runs stress → spike → soak sequentially, samples resources every 15 seconds and writes progress automatically. To run only one profile, append `--profiles stress`, `--profiles spike` or `--profiles soak`.

The PC must remain powered on with network access for cloud authentication/database calls. The runner temporarily requests that Windows stay awake while it runs; it does not change permanent power settings. Closing a foreground terminal or restarting the PC interrupts the test.

## Outputs / follow progress

`results/extended/latest-run.json` points to the actual run folder:

| File                                                    | Purpose                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `progress.json`                                         | Active phase, elapsed/planned time, counts, errors and latest resource sample. |
| `RESULTS.md`, `run-manifest.json`                       | Updated completion state and results. **Running/incomplete is not passed.**    |
| `<test>/stage-summary.json`                             | Results for each stress/spike stage.                                           |
| `<test>/samples.csv`                                    | Redacted measured requests, timing, stage and request ID.                      |
| `<test>/resources.jsonl`                                | Backend, AI and k6 CPU, private/RSS memory, threads/handles; system free RAM.  |
| `<test>/loki-events.json`                               | Actual forwarding logs matched by request ID.                                  |
| `<test>/metrics.json.gz`, `k6-summary.json`             | Raw k6 evidence and aggregate metrics.                                         |
| `<test>/k6-dashboard.html`, `latency-and-resources.png` | Offline dashboard and latency/resource chart.                                  |
| `source-snapshot/`                                      | Exact public settings/code used; no credentials.                               |
| `healthpal-extended-performance.zip`                    | Report bundle generated when the runner ends.                                  |

In Grafana, filter by `hp-<run timestamp>-stress-`, `hp-<run timestamp>-spike-` or `hp-<run timestamp>-soak-`. Resource charts come from local process sampling; the existing Grafana dashboard covers AI forwarding logs.

## Interpretation / stop conditions

Prospective **diagnostic budgets**, not inherited thesis or production SLOs: stress/spike p95 below 5 seconds and HTTP errors below 5%; soak p95 below 2 seconds and HTTP errors below 1%; zero malformed successful responses and zero authentication failures. Report threshold failures honestly. HTTP errors and malformed HTTP 200 responses are counted separately here; the short baseline script keeps its original rules.

The runner stops its own k6 process for low host RAM/disk, 20 consecutive HTTP errors, malformed HTTP 200 responses, vanished monitored processes or an owner-created `STOP` file in the run folder. Failed low-load recovery prevents the next profile. It does not stop or reconfigure the backend/AI. Ctrl+C stops a foreground run; an interrupted soak must be repeated, not represented as four hours completed.

Memory growth is an investigation signal, not proof of a leak. Windows working-set trimming, caches, authentication/network variation and running everything on one PC affect results. No training, Mobile timing or diary saving occurs.

Definitions: Grafana's official [stress](https://grafana.com/docs/k6/latest/testing-guides/test-types/stress-testing/), [spike](https://grafana.com/docs/k6/latest/testing-guides/test-types/spike-testing/) and [soak](https://grafana.com/docs/k6/latest/testing-guides/test-types/soak-testing/) guidance. Project-context `context/source-policy.md` distinguishes research scope from historical plans; this explicitly requested work is a recognition-only extension, not evidence that platform-wide proposal commitments are complete.
