# harness-triage

Check a week of human-in-the-loop robot rollouts, repair what can be repaired, sign off, and export the fine-tuning manifest. It runs in the browser, so logs stay on your machine.

**Try it: https://jahnavi-yelamanchi.github.io/harness-triage/**. Click **Open** on an example. To try the upload, download [rig-fault.zip](examples/rig-fault.zip), [healthy.zip](examples/healthy.zip) or [edge-cases.zip](examples/edge-cases.zip) and drop it on the page.

![demo](docs/demo.gif)

## The workflow

**Team:** robot data ops, the people running a model-on-robot, human-takes-over loop. **Trigger:** the weekly batch of rollout episodes lands. **Output:** a signed-off training manifest of clean episodes and recovery clips, or a held batch with a ticket for the rig team.

**Pain:** before recovery data can go into fine-tuning, someone has to scrub every episode for frozen cameras, stuck encoders, clock offsets and takeover logs that don't match the telemetry. Today that is hours of plotting per batch.

```
intake → validate → analyze → decide → sign-off (human) → act → verify → report
```

| Stage | What it does |
|---|---|
| validate | per episode: telemetry gaps, camera freeze, camera clock offset, encoder glitch, stuck encoder (reading frozen while the command moves), joint limits, missing outcome label, console takeover log vs telemetry |
| analyze | takeover segments, autonomy, takeovers per policy-minute, handback success and recovery clips, by model and against last week |
| decide | ship, or hold when one fault repeats across the rig (≥25% of episodes) or more than 20% of episodes are rejected |
| sign-off | you approve or override; an override needs a reason; who/why/when goes into the case |
| act | shifts camera clocks, interpolates glitches, rewrites the takeover log, writes the manifest or the rig ticket |
| verify | re-validates the repaired data and checks the manifest against the verdicts |

Every stage appends to one JSON **case** (`harness-triage/case@1`), which is the audit trail. Export it from the page, or find past cases on the device (localStorage).

## Input

One CSV per episode at the control rate: `t, source (policy|human), cam_<name>_t, q_<joint>, a_<joint>`, plus `batch.json` (task, model, outcome, takeover times from the operator console). Joint names follow ALOHA/ViperX. Drop a `.zip` or loose files.

```bash
node cli.js examples/rig-fault.zip -o case.json        # exit 0 ship, 2 hold, 1 error
node cli.js batch/ --by "name" --decision hold --reason "..."
uvx --with pyarrow --with pandas --with huggingface_hub \
  python tools/lerobot_export.py lerobot/aloha_static_coffee --episodes 0:5 --outcome success --out batch/
```

`tools/lerobot_export.py` turns any LeRobot v3 dataset on the Hub into a batch. CI runs it on real ALOHA data and then runs the pipeline on the result.

## Evals

```bash
npm test        # parsers, zip reader, detectors, decision, sign-off
npm run eval    # writes eval/results.json; exits 1 if a gate fails (gates in eval/gates.json, set before the first run)
```

| Eval | What | Gate | Latest |
|---|---|---|---|
| Fault detection | 40 seeded batches, 960 episodes, 308 injected faults (8 types) | recall ≥ 95%, precision ≥ 95% | 98.1% / 100% |
| Clean batches | 240 fault-free episodes at 50 and 100 Hz; any finding is a false alarm | ≤ 1% of episodes | 0% |
| Takeover segments | detected vs true human-control windows | ≥ 99% | 100% |
| Episode verdict | accept / repair / reject vs ground truth | ≥ 95% | 99.5% |
| End to end | proposed batch decision vs the decision with perfect detection, 50 batches | ≥ 95% | 100% |
| Repairs | repaired episodes re-validate clean | 100% | 61/61 |
| **Real data** ([lerobot/aloha_static_coffee](https://huggingface.co/datasets/lerobot/aloha_static_coffee)) | 40 held-out real teleop episodes: false alarms | ≤ 5% | 0% |
| Real data + injected faults | spike / limit / stuck encoder / gap injected into real signals | recall ≥ 90% | 98.5% (134/136) |
| Throughput | 100 episodes × 60 s × 50 Hz (300k rows), Node 22, M3 Pro | ≥ 100k rows/s | 225k rows/s |

## Known limits

- **Stuck encoder recall is 88.7%** (47/53 synthetic, plus 2 of the real-data misses). A frozen reading is only flagged when the command moved ≥ 0.15 rad during the freeze. Ground truth counts any freeze that is off by > 0.1 rad, so freezes during slow motion are missed. The 0.15 rad floor came from episodes 0–9 of the real dataset: real encoders sit bit-identical for up to 7.5 s while the command drifts up to 0.057 rad. Grippers are skipped, because a gripper squeezing an object is stalled on purpose.
- Camera checks use frame timestamps only. A camera that keeps sending identical images with fresh timestamps is not caught.
- The real-data evals cover joint signals only. LeRobot stores frames already aligned, so camera checks are scored on synthetic data alone.
- The decision rule (25% systemic, 20% rejected) is a policy choice. End-to-end accuracy measures detection errors flipping it, not whether the rule is right.

## Layout

```
index.html, style.css, app.js     UI (no build step, no dependencies)
core/parse.js                     episode CSV, batch.json, zip reader
core/stages.js                    checks, metrics, decision, repairs
core/pipeline.js                  the case and the stage runner
eval/                             seeded generator (npm run examples), eval runner, gates, real ALOHA fixture
tools/lerobot_export.py           LeRobot v3 dataset → batch
```

Built by [Jahnavi Yelamanchi](https://github.com/jahnavi-yelamanchi). Independent project, not affiliated with any robotics company.
