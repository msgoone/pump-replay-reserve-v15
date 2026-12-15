// GODFERRY V15 entrypoint: crowd gate, dense ladder, earned cap, long hold.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.decide(state, batch);
  },
});
