/** The right to publish, for as long as it lasts. Get it from {@link ILeaderElection}. */
export interface ILeadership {
  /**
   * Aborts when the leadership ends or may have ended: it was released, or the instance can no
   * longer prove that it holds it (the lock connection failed or stopped answering). When it
   * aborts because of a failure, its `reason` is the error. The leader must stop publishing
   * when it aborts.
   */
  readonly lost: AbortSignal;

  /** Gives the leadership up, so another instance can take it. Never throws. */
  release(): Promise<void>;
}

/**
 * Makes sure that only one relay publishes at a time. Events of one ledger must leave in order,
 * and two relays sending the same events at once could break that.
 *
 * The election gives no fence: when the leadership is lost, the old leader may still have a
 * send in flight for a short while, while the new leader starts. So the guarantee is "one
 * publisher at a time, except for a brief overlap after a failure", and consumers must drop an
 * event that they already handled, by `ledgerId` and `logSeq` (they must do it anyway, because
 * delivery is at-least-once).
 */
export interface ILeaderElection {
  /**
   * Tries to become the leader, without waiting.
   *
   * @returns The leadership, or `undefined` when another instance is the leader.
   * @throws When the election could not be tried (the database is not reachable).
   */
  tryAcquire(): Promise<ILeadership | undefined>;
}

/** Nest DI token for {@link ILeaderElection}. */
export const LEADER_ELECTION = Symbol('LEADER_ELECTION');
