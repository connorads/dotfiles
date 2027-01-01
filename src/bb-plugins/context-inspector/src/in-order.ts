/** Runs the tasks of one key one after another, in the order they were asked for. Different keys do not wait for each other. */
export function createInOrder(): <T>(key: string, task: () => Promise<T>) => Promise<T> {
  const last = new Map<string, Promise<unknown>>();
  return (key, task) => {
    const run = (last.get(key) ?? Promise.resolve()).then(task, task);
    last.set(key, run);
    const forget = () => { if (last.get(key) === run) last.delete(key); };
    run.then(forget, forget);
    return run;
  };
}
