# OpenClaw Runtime POC

A small, manually dispatched evaluation of the official OpenClaw npm package in a disposable GitHub Actions runner.

## Pinned runtime

- Package: `openclaw@2026.12.7`
- Provenance source commit: `88ad547ec926f908c0d38e5082b7d21c86858c12`
- Runtime: Node.js 24.22.1
- License: OpenClaw is MIT licensed. The npm package retains its upstream license and notices; this repository does not copy OpenClaw source.

## Safety and scope

All tasks use synthetic fixtures and an in-process OpenAI-compatible mock provider. No real model API key, organizational data, database, messaging channel, or public port is used. Runtime tests run in a read-only Docker container with no network, no host mounts, dropped Linux capabilities, bounded CPU, memory, process count, and temporary state.

The mock reports synthetic token counts only. They do not represent real model quality, provider usage, or cost.

## Run

In GitHub Actions, select **OpenClaw Runtime POC** and choose **Run workflow**. The workflow has no push or pull-request trigger, uses the standard `ubuntu-24.04` runner, and stops at 25 minutes. It prints a sanitized JSON test summary and resource measurements; it does not upload artifacts or use Actions cache.

## Checks

The workflow covers headless execution, Persian input, JSON output, the local mock provider, a read-only synthetic fixture, error/timeout/cancellation handling, isolated ephemeral sessions, restricted tools and network, synthetic token reporting, telemetry/update controls, and container resource limits.

See `THIRD_PARTY_NOTICES.md` for licensing notes.
