# Night Shift Trace Crew

Two Omega agents triage repository hygiene in the bundled synthetic Paper Lantern repository. Scanner runs after a deterministic inventory of aged TODO/FIXME markers, dependency notes, flaky-test markers and missing local documentation targets. Reporter combines the counts and triage into a briefing. The Markdown report lists reviewable changes and evidence locations. The workflow never changes the sample.

## Run locally

Requires Node.js 22.18+ and Ollama. With the Ollama server running:

```powershell
ollama pull qwen3:4b
npm ci
npm run check
npm test
npm start -- sample-run
```

By default the model runs on the local Ollama server at port 11434. Set `OLLAMA_PORT` and `OLLAMA_MODEL` in your environment or a local copy of `.env.example`. The app requests CPU inference and caps generation at 240 tokens per attempt. It retries failed agent steps at most once.

## Run artifacts and recovery

`runs/<id>/` contains UTC JSON Lines events, findings, the latest resumable Omega checkpoint and the final morning report. A SQLite write lock prevents two processes from owning one run ID. Omega saves each checkpoint before advancing. Use the same ID after an abrupt stop to recover completed steps. An operation that was in flight may run again. Report and findings writes use a flushed temporary file and atomic rename.

To observe recovery with the real local model, run with a fresh ID, watch `events.jsonl` in a second terminal and stop the Node process after Reporter starts. Restart with the same ID and look for `run.resumed` with `brief` as its next step. The test suite also performs a real process kill with a local model fixture and verifies that the scan and Scanner model call occur once.

```powershell
npm start -- sample-night --overnight
```

Overnight mode performs seven passes spaced one hour apart, with the first pass starting immediately. Keep the host awake. An unchanged scan reuses the last report and consumes zero model tokens. The final report records completed monitoring passes. Completed passes are skipped on restart. A pass that was interrupted resumes from its own checkpoint. Waiting for the next pass starts again if the process exits during the wait. Overnight mode on the demo host requires NVIDIA telemetry via `nvidia-smi`. It checks trailing CPU, GPU memory and GPU compute averages and stops if the host reaches the 90% threshold or telemetry fails.

## Agent tracing

For Sentry ingest, put the DSN of a free Node project with paid on-demand usage disabled in your local `.env`. Leave it blank for an offline run. The Sentry SDK exports named agent, model and tool spans, Ollama-reported token counts, durations and failure codes. It omits prompts, model output, source files, filesystem paths and tool arguments. A successful flush means the SDK drained its buffer. Verify receipt in Sentry.

In Sentry, open **Dashboards → AI Agents**, then capture the Scanner and Reporter model spans with latency and usage. Capture the tool spans and group evidence using the run ID on the agent spans. For a live incident, capture the failing span and a fresh successful comparison. Keep raw run artifacts local.

## References

- [Omega crash-safe workflow recipe](https://github.com/future-agi/omega/tree/main/examples/cookbook/39-crash-safe-workflow) for the checkpoint event and resume API.
- [Omega nightly scheduling recipe](https://github.com/future-agi/omega/tree/main/examples/cookbook/41-nightly-scheduled-agent) for the recurring run pattern.
- [Sentry Node manual agent instrumentation](https://docs.sentry.io/platforms/javascript/guides/node/agent-tracing/manual-instrumentation/) for span names and token attributes.

Tirion with local Ollama created the synthetic repository README and implemented the initial scanner. The scanner was subsequently reviewed and corrected for path handling, date-only markers and file eligibility.

## Sonar-guided repair preview

This evidence branch adds an optional Omega workflow for the synthetic remediation fixture. It reads one open SonarQube Cloud issue from a pull request, accepts only the fixture's allowlisted `S7773` issue, delegates the edit to offline Tirion, and runs three assertions before depositing a review candidate under `runs/`. The original file stays in place. A human can inspect the candidate and request a new PR analysis.

With offline local Ollama configured in Tirion, set `TIRION_EXE` and `TIRION_SETTINGS_PATH` to your installed CLI and local profile. Run `node src/repair-preview.ts <pr-number>` while the eligible fixture issue is open. The preview is a separate smoke from the six-hour run on main. The PR receipt records the original issue, worker session and verification result.

The project also used Codex for workflow integration, validation, tracing, evidence preparation and review.

The [runtime receipt](evidence/runtime-receipt.json) preserves the actual six-hour and pull-the-plug event timestamps for the pinned main revision. The [paired Sentry receipt](evidence/sentry-paired-evidence.json) lists all ten model-run measurements, trace IDs, token counts and normalized report digests.
