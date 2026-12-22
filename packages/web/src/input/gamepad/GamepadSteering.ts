import { AXIS_NEUTRAL_THRESHOLD, type PadSnapshot } from './gamepad';

/** A piece claimed by the D-pad never falls back to a drifting stick. */
export class GamepadSteering {
  private dpadOwned = false;
  private stickArmed = false;

  beginPiece(): void {
    this.dpadOwned = false;
    this.stickArmed = false;
  }

  suspend(): void {
    this.stickArmed = false;
  }

  allowStick(pad: PadSnapshot | null, dpadSteering: boolean): boolean {
    if (!pad) {
      this.suspend();
      return false;
    }
    if (dpadSteering) this.dpadOwned = true;
    if (this.dpadOwned) return false;
    if (Math.abs(pad.axes[0] ?? 0) < AXIS_NEUTRAL_THRESHOLD &&
        Math.abs(pad.axes[1] ?? 0) < AXIS_NEUTRAL_THRESHOLD) {
      this.stickArmed = true;
    }
    return this.stickArmed;
  }
}
