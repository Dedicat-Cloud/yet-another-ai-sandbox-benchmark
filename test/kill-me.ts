/** Started by harness.test.ts, then killed with SIGKILL while sandboxes are running. */
import { sleep } from '../core/clock.ts';
import { bench, caseOf, cfg } from './helpers.ts';

const dir = process.argv[2];
if (!dir) throw new Error('needs a directory');
const b = bench({}, dir);
const done = b.run(cfg([{ suite: 'startup', cases: [caseOf({ id: 's', burst: 3, options: { state_check_s: 60, measure_size: false } })] }]));
while (b.fake.calls.length < 3) await sleep(10);
await sleep(300);
console.log('ready');
await done;
