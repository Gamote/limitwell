import { NodeExchange } from "./node-exchange.js";

/**
 * For a framework that tells nobody when a route has ended with an error, and in which an app may answer with any status
 * for one. All that is known of the end is the status.
 */
export class StatusExchange extends NodeExchange {
  /** Whatever came only after the caller had left has to be a success, or nobody knows how the attempt ended. */
  override get wasStopped(): boolean {
    return this.callerLeft && !this.isStatusSent && this.status >= 400;
  }

  /** Many routes answer nobody when their caller has left. That says something only where the route is for attempts. */
  override get isSilenceFailure(): boolean {
    return this.isForAttempts;
  }

  /** A WebSocket never answers. Its work is over with its connection. */
  override get isTakenOver(): boolean {
    return this.isUpgrade && this.callerLeft;
  }
}
