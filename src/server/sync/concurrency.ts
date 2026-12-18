import { runtimeWork } from "../runtime-work.js";
/** Runs work with a fixed maximum number of in-flight promises. */
export async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      const index = nextIndex++;
      if (index >= values.length) return;
      results[index] = await mapper(values[index]!);
    }
  }

  const normalizedConcurrency = Number.isFinite(concurrency) && concurrency > 0 ? Math.floor(concurrency) : 1;
  const workerCount = Math.min(normalizedConcurrency, values.length);
  await runtimeWork.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
