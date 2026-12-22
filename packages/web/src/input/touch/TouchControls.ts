import type { InputAction } from '@neonfall/core/engine/actions';
import type { ControlType } from '@neonfall/core/net';
import { createGestureState, rebaseGesture, resolveGesture, type GestureFrame, type HitArea } from './gestureLogic';
import { gestureControlType } from './gestureControlType';
import { traceGesture } from './gestureTrace';
import type { InputSettings } from '../settings';

export interface TouchControlGeometry {
  holdAreaFor?: (width: number, height: number) => HitArea | null;
  columnPixelsFor?: (width: number, height: number) => number;
  /** Two-finger swipe up Tilts; only projected 3D matches have a Tilt. */
  allowTilt?: boolean;
}

/** One match's pointer tracking and gesture interpretation; never reused by another match. */
export class TouchControls {
  private readonly target: HTMLElement;
  private settings: InputSettings;
  private readonly emit: (action: InputAction, controlType: ControlType) => void;
  private readonly geometry: () => TouchControlGeometry;
  private gesture = createGestureState();
  private readonly pointers = new Set<number>();
  private maxDuringGesture = 0;
  private pressX = 0;
  private pressY = 0;
  private holdArea: HitArea | null = null;
  private columnPixels = 0;
  private allowTilt = false;
  private acceptingGesture = false;
  private enabled = false;
  private disposed = false;

  constructor(
    target: HTMLElement,
    settings: InputSettings,
    emit: (action: InputAction, controlType: ControlType) => void,
    geometry: () => TouchControlGeometry = () => ({}),
  ) {
    this.target = target;
    this.settings = settings;
    this.emit = emit;
    this.geometry = geometry;
    // Releases must still be observed while game over or a menu blocks gameplay.
    target.addEventListener('pointerdown', this.onDown);
    target.addEventListener('pointerup', this.onUp);
    target.addEventListener('pointercancel', this.onCancel);
  }

  private onDown = (event: PointerEvent): void => {
    if (this.pointers.size === 0) {
      const rect = this.target.getBoundingClientRect();
      const geometry = this.geometry();
      this.pressX = event.clientX - rect.left;
      this.pressY = event.clientY - rect.top;
      this.holdArea = geometry.holdAreaFor?.(rect.width, rect.height) ?? null;
      this.columnPixels = geometry.columnPixelsFor?.(rect.width, rect.height) ?? 0;
      this.allowTilt = geometry.allowTilt ?? false;
    }
    this.pointers.add(event.pointerId);
    this.maxDuringGesture = Math.max(this.maxDuringGesture, this.pointers.size);
  };

  private onUp = (event: PointerEvent): void => {
    this.pointers.delete(event.pointerId);
  };

  private onCancel = (event: PointerEvent): void => {
    this.onUp(event);
    this.cancelGesture();
  };

  setEnabled(enabled: boolean): void {
    if (this.disposed || this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) this.cancelGesture();
  }

  configure(settings: InputSettings): void {
    this.settings = settings;
  }

  cancelGesture(): void {
    this.acceptingGesture = false;
    this.gesture = createGestureState();
  }

  rebaseGesture(): void {
    rebaseGesture(this.gesture);
  }

  handle(frame: Omit<GestureFrame, 'x' | 'y'>, event: Event): void {
    if (this.disposed) return;
    if (frame.first) {
      this.maxDuringGesture = Math.max(1, this.pointers.size);
      this.acceptingGesture = this.enabled;
    }
    if (!this.enabled || !this.acceptingGesture) {
      if (frame.last) this.maxDuringGesture = 0;
      return;
    }
    const actions = resolveGesture(
      this.gesture,
      {
        ...frame,
        touches: Math.max(frame.touches || 1, this.maxDuringGesture),
        x: this.pressX,
        y: this.pressY,
      },
      this.settings,
      this.holdArea,
      this.columnPixels || this.settings.dragCellPixels,
      this.allowTilt,
    );
    traceGesture(frame, actions, this.gesture, this.settings);
    for (const action of actions) this.emit(action, gestureControlType(event));
    if (frame.last) {
      this.acceptingGesture = false;
      this.maxDuringGesture = 0;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.enabled = false;
    this.cancelGesture();
    this.target.removeEventListener('pointerdown', this.onDown);
    this.target.removeEventListener('pointerup', this.onUp);
    this.target.removeEventListener('pointercancel', this.onCancel);
    for (const pointerId of this.pointers) {
      if (this.target.hasPointerCapture(pointerId)) this.target.releasePointerCapture(pointerId);
    }
    this.pointers.clear();
  }
}
