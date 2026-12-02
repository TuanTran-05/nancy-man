type QueryDatabase = {
  query: <T>(sql: string, parameters?: readonly unknown[]) => Promise<{ rows: T[] }>;
};

export class PostgresMetricDedupPartitionScheduler {
  private successfulDay: string | undefined;
  private lastAttempt: { day: string; at: number } | undefined;

  constructor(
    private readonly input: {
      database: QueryDatabase;
      onError: (error: unknown) => void;
      retryIntervalMs?: number;
    }
  ) {}

  async schedule(now: Date): Promise<void> {
    const day = now.toISOString().slice(0, 10);
    if (this.successfulDay === day) return;
    const nowMs = now.getTime();
    const retryIntervalMs = this.input.retryIntervalMs ?? 5 * 60_000;
    if (
      this.lastAttempt?.day === day &&
      nowMs - this.lastAttempt.at < retryIntervalMs
    ) {
      return;
    }

    this.lastAttempt = { day, at: nowMs };
    try {
      await this.input.database.query(
        'SELECT ensure_realtime_metric_dedup_partitions(current_date)'
      );
      this.successfulDay = day;
      this.lastAttempt = undefined;
    } catch (error) {
      try {
        this.input.onError(error);
      } catch {
        // Reporting a maintenance failure must not stop the notifier poll loop.
      }
    }
  }
}
