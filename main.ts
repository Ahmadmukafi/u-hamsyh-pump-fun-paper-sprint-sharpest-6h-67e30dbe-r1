// Sharpest Six — entrypoint for the Pump.fun Paper Sprint (sharpest 6h trader).
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the wire shim is
// the kit's sdk/ts/makefun-bot.ts, vendored byte for byte under vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
