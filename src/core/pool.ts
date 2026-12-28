/** 同時に size 本まで流し、結果を items の順に返す。1 つ失敗したら残りを始めず、流れている分を待ってから投げる。 */
export async function pool<T, R>(items: readonly T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lanes = await Promise.allSettled(
    Array.from({ length: Math.max(1, Math.min(size, items.length)) }, async () => {
      for (let i = next++; i < items.length; i = next++) {
        try {
          out[i] = await run(items[i]);
        } catch (e) {
          next = items.length;
          throw e;
        }
      }
    }),
  );
  const failed = lanes.find((l) => l.status === "rejected");
  if (failed) throw failed.reason;
  return out;
}
