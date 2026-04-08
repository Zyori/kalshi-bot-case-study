/**
 * Resolution guard: utility for calculating time-to-resolution.
 * V5: Exit urgency removed (no seller). Only static TTR calculation remains.
 */
export class ResolutionGuard {
  static timeToResolution(expirationTime: string, nowMs: number = Date.now()): number {
    const expirationMs = new Date(expirationTime).getTime();
    return Math.max(0, expirationMs - nowMs);
  }
}
