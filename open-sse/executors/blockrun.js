import { DefaultExecutor } from "./default.js";

/**
 * BlockRun (blockrun.ai) free lane — hedged executor.
 *
 * Measured on the durian gateway 2026-12-08: blockrun's keyless free tier
 * sometimes accepts a request and then sends nothing at all — no headers, no
 * bytes — for 60s+ before finally answering 429 FREE_MODEL_FAILED ("capacity
 * exhausted"). Direct-to-upstream probing shows the same shape, so it is the
 * provider, not the gateway. Meanwhile a second attempt for the *same* prompt
 * frequently answers in 0.5-1.5s: capacity is per-request, not per-model.
 *
 * So one client request fans out to several identical upstream attempts,
 * staggered, and the first 2xx that returns headers wins; the rest are aborted.
 * A request only fails when every attempt settled without a 2xx, and in that
 * case the real upstream verdict (429/402/5xx) is what the client receives —
 * never a synthetic error while an attempt is still in flight.
 *
 * Knobs (env):
 *   BLOCKRUN_HEDGE_ATTEMPTS            total attempts per client request (3)
 *   BLOCKRUN_HEDGE_DELAY_MS            stagger between attempt starts (3500)
 *   BLOCKRUN_HEDGE_STREAM_TIMEOUT_MS   per-attempt watchdog, stream (9000)
 *   BLOCKRUN_HEDGE_JSON_TIMEOUT_MS     per-attempt watchdog, non-stream (45000)
 *
 * The non-stream watchdog is much longer on purpose: a JSON request only gets
 * headers when the whole answer is generated, and a reasoning model legitimately
 * needs 10-40s for that. The stream watchdog only has to cover the wait for the
 * first SSE frame, which is where blockrun actually hangs.
 */

function envInt(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

export class BlockRunExecutor extends DefaultExecutor {
  constructor(provider = "blockrun") {
    super(provider);
  }

  async execute(args = {}) {
    const { stream, signal, log } = args;
    const maxAttempts = envInt("BLOCKRUN_HEDGE_ATTEMPTS", 3);
    const staggerMs = envInt("BLOCKRUN_HEDGE_DELAY_MS", 3500);
    const watchdogMs = stream
      ? envInt("BLOCKRUN_HEDGE_STREAM_TIMEOUT_MS", 9000)
      : envInt("BLOCKRUN_HEDGE_JSON_TIMEOUT_MS", 45000);

    const attempts = [];
    const timers = [];
    let launched = 0;
    let settled = 0;
    let winner = null;
    let bestFailure = null;
    let firstError = null;
    let finished = false;
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });

    const finish = () => {
      if (finished) return;
      finished = true;
      resolveDone();
    };

    const onSettled = (attempt, outcome) => {
      if (finished) return;
      settled++;
      if (outcome.kind === "ok") {
        if (!winner) {
          winner = outcome;
          finish();
        }
        return;
      }
      if (outcome.kind === "nonok") bestFailure = outcome;
      if (outcome.kind === "error" && !firstError) firstError = outcome.error;

      // Outcome is a dead end: replace it while the budget allows.
      if (launched < maxAttempts) {
        spawn("replacement");
        return;
      }
      if (settled >= launched) finish();
    };

    const spawn = (reason) => {
      if (finished || winner) return;
      const idx = launched++;
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error(`hedge attempt ${idx + 1} watchdog (${watchdogMs}ms)`)),
        watchdogMs
      );
      const attemptSignal = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;
      const attempt = { idx, controller, reason };
      attempts.push(attempt);

      super.execute({ ...args, signal: attemptSignal })
        .then((result) => {
          clearTimeout(timer);
          const ok = result?.response?.ok;
          log?.info?.(
            "HEDGE",
            `${this.provider} | attempt ${idx + 1}/${maxAttempts} (${reason}) -> ${result?.response?.status}`
          );
          onSettled(attempt, ok
            ? { kind: "ok", result, controller }
            : { kind: "nonok", result, controller, status: result?.response?.status });
        })
        .catch((error) => {
          clearTimeout(timer);
          if (finished) return;
          // Client went away: stop everything, do not report an upstream error.
          if (signal?.aborted) { finish(); return; }
          log?.info?.(
            "HEDGE",
            `${this.provider} | attempt ${idx + 1}/${maxAttempts} (${reason}) failed: ${error?.message || error}`
          );
          onSettled(attempt, { kind: "error", error, controller });
        });
    };

    spawn("initial");
    for (let i = 1; i < maxAttempts; i++) {
      timers.push(setTimeout(() => spawn("stagger"), i * staggerMs));
    }

    await done;
    timers.forEach(clearTimeout);
    for (const attempt of attempts) {
      if (!winner || attempt.controller !== winner.controller) {
        attempt.controller.abort(new Error("hedge settled"));
      }
    }

    if (winner) {
      return {
        response: winner.result.response,
        url: winner.result.url,
        headers: winner.result.headers,
        transformedBody: winner.result.transformedBody,
      };
    }
    if (bestFailure) {
      // A real provider verdict (429 capacity, 402 x402 challenge, 5xx) — pass it through.
      return {
        response: bestFailure.result.response,
        url: bestFailure.result.url,
        headers: bestFailure.result.headers,
        transformedBody: bestFailure.result.transformedBody,
      };
    }
    throw firstError || new Error(`${this.provider}: all ${launched} hedged attempts failed`);
  }
}

export default BlockRunExecutor;
