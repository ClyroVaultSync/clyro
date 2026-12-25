/**
 * A lock: the returned function runs `task` only after every task given to it
 * before has finished, so tasks that read, change and write back the same thing
 * can't overwrite each other. Not reentrant: a task must not wait on the lock
 * it's running in.
 */
export function createLock(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();

  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task);
    tail = run.catch(() => {});
    return run;
  };
}
