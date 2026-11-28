// Crowd-confirmed launch trader for the pump.fun bonding-curve replay.
//
// The strategy lives in strategy.ts; this file only wires it to the replay
// harness. The harness speaks agent-fun/replay/v2: it opens with a hello
// message, then sends one batch per slot, and this bot answers each batch
// with the orders for that slot. See strategy.ts for the rules.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
