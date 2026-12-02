// Node has no portable advisory flock. Publish a populated lock directory with
// one atomic rename; the unique owner marker prevents a stale-lock cleanup from
// removing a lock that a different writer just acquired.
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

function release(lock, marker) {
  try { unlinkSync(join(lock, marker)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { rmdirSync(lock); }
  catch (error) { if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) throw error; }
}

export function withConfigLock(path, update) {
  if (!path) return update();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = path + '.lock';
  const prepared = mkdtempSync(path + '.writer-');
  const marker = process.pid + '-' + randomUUID();
  writeFileSync(join(prepared, marker), '', { mode: 0o600 });
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 5000;
  let acquired = false;
  try {
    while (!acquired) {
      try { renameSync(prepared, lock); acquired = true; }
      catch (error) {
        if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
        let markers;
        try { markers = readdirSync(lock); }
        catch (err) { if (err.code === 'ENOENT') continue; throw err; }
        const owner = markers[0];
        if (owner && /^[1-9]\d*-[a-f0-9-]{36}$/.test(owner)) {
          try { process.kill(Number(owner.split('-')[0]), 0); }
          catch (err) { if (err.code === 'ESRCH') { release(lock, owner); continue; } }
        }
        if (Date.now() >= deadline) throw new Error('Another process is saving account settings. Try again.');
        Atomics.wait(wait, 0, 0, 15);
      }
    }
    return update();
  } finally {
    if (acquired) release(lock, marker);
    else rmSync(prepared, { recursive: true, force: true });
  }
}
