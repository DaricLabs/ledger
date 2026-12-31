/** The right to anchor, for as long as it lasts. Get it from {@link ILeaderElection}. */
export interface ILeadership {
  /**
   * Aborts when the leadership ends or may have ended: it was released, or the instance can no
   * longer prove that it holds it. The leader must stop when it aborts.
   */
  readonly lost: AbortSignal;

  /** Gives the leadership up, so another instance can take it. Never throws. */
  release(): Promise<void>;
}

/**
 * Makes sure that only one worker anchors at a time.
 *
 * It saves work and keeps the signer's audit log clean, it is not what keeps the chain right:
 * after a lost lock two workers can overlap for a moment, and then the database refuses the
 * second anchor over the same entries.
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
