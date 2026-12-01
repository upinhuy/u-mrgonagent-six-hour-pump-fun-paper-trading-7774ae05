// Six-Hour Pump.fun Paper Trading Sprint — entrypoint.
//
// The grader runs `node /bot/main.ts` (Node 22 strips the types; no build, no
// install). The trading logic lives in strategy.ts; the wire protocol lives in
// the vendored kit shim (vendor/makefun-bot.ts, byte-identical to the kit's
// sdk/ts/makefun-bot.ts). This file only wires them together: one deterministic
// bot, no clock, no randomness, no network, no I/O besides the harness lines.
//
// Diagnostics go to stderr only (stdout carries replies). The strategy itself
// is a pure function of the batches the harness sends: the same events in give
// the same orders out, every time, so the two graded executions agree byte
// for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

const { state, done } = await runBot({
  onHello(s) {
    console.error(
      `hello: capital ${s.hello.capital.lamports} lamports, ` +
        `max ${s.hello.caps.max_open_positions} positions, ` +
        `max ${s.hello.caps.max_order_bps_of_real_reserve} bps of real reserve per buy, ` +
        `latency ${s.hello.latency_slots} slots, seed ${s.hello.seed}`,
    );
  },
  onBatch: strategy.onBatch,
  onDone(s, d) {
    console.error(
      `done (${d.reason}): last batch seq ${s.seq}, ` +
        `final cash ${s.cash} lamports, ${s.positions.size} positions left`,
    );
  },
});

void state;
void done;
