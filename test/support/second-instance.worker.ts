// A second "instance" of the receiver, in its own thread with its own SQLite
// connection to the same on-disk file. It takes the write lock, writes the
// event row, signals the main thread, then holds the lock (uncommitted) for a
// while before committing. That opens a real window in which the main thread
// can run its own check and insert against the same database.
//
// Signal protocol (Int32Array over workerData.signal):
//   [0] = 1  the worker holds the write lock with the event row written but not committed

import { parentPort, workerData } from 'node:worker_threads';
import { Store } from '../../src/store.ts';
import { Processor } from '../../src/processor.ts';
import type { SimProviderEvent } from '../../src/schema.ts';

interface Input {
  file: string;
  mode: 'store-insert' | 'processor';
  event: SimProviderEvent;
  holdMs: number;
  signal: SharedArrayBuffer;
}

const input = workerData as Input;
const flag = new Int32Array(input.signal);
const sleeper = new Int32Array(new SharedArrayBuffer(4));

function signalHoldingAndWait(): void {
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
  Atomics.wait(sleeper, 0, 0, input.holdMs); // keep the write lock, uncommitted
}

const store = new Store(input.file);
try {
  if (input.mode === 'store-insert') {
    const e = input.event;
    const inserted = store.transaction(() => {
      const ok = store.insertEventIfNew({ id: e.id, type: e.type, order_id: e.data.order_id, created: e.created, payload: JSON.stringify(e), received_at: 0 });
      signalHoldingAndWait();
      return ok;
    });
    parentPort?.postMessage({ inserted });
  } else {
    const processor = new Processor(store, {
      faultInjector: (point) => {
        if (point === 'after_event_insert') signalHoldingAndWait();
      },
    });
    parentPort?.postMessage({ outcome: processor.handleEvent(input.event) });
  }
} finally {
  store.close();
}
