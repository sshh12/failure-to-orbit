/**
 * Audio contracts. The audio engine (src/audio) is a pure consumer of SimSnapshot + listener state.
 */
import type { Vec3 } from '../math/vec3';
import type { DefLibrary } from './defs';
import type { ViewKind, ViewMode } from './render';
import type { SimSnapshot } from './sim';

export type AudioBusName = 'engines' | 'aero' | 'reentry' | 'events' | 'cabin' | 'ui' | 'master';

/**
 * v2 buses: menu and flight music, and quick-comms.
 *
 * Not yet members of `AudioBusName`: `AudioProbe.buses` has one entry per bus and the engine builds it
 * (src/audio), so the lead joins this type to `AudioBusName` in the lead step before wave 4.1, when
 * `shell-menu` adds the buses.
 */
export type AudioBusNameV2 = 'music' | 'comms';

export interface AudioListener {
  mode: ViewMode;
  /** Branch on this, not on `mode`: 'interior' = cabin mix, 'external' and 'map' = outside listener. */
  kind: ViewKind;
  /** Vessel the listener is inside (cockpit, cabin), or null: outside, or in a room of a thing that stands (`kind` is 'interior' then). */
  insideVesselId: string | null;
  /**
   * Vessel an EXTERNAL rig rigidly follows (the chase rig, a later EVA third-person rig tethered to the ship):
   * the listener hears a faint structure-borne share of that vessel's sources, faded with its distance from
   * the vessel. `null` for a free or ground-fixed camera, for an interior listener (`insideVesselId` says
   * which hull it is coupled to) and for the map over a vessel in view. Producers derive it from `CameraState.focusVesselId` of an
   * 'external' camera (src/camera/listener.ts); the audio engine never guesses attachment from distance.
   */
  attachedVesselId: string | null;
  /**
   * Listener position in the VES frame of THE VESSEL THE VIEW FOLLOWS (`SimSnapshot.followedVesselId`: the
   * craft the viewer sits in, and equally one that is only watched - a craft that was left, a piece of debris),
   * m (external cameras: where the chase camera is). A presentation-only vessel (`VesselSnapshot.presentation`)
   * is never the vessel heard. WITH NO VESSEL IN VIEW (somebody on foot, a watcher, the menu) there is no such
   * frame: position, forward and up are told in ROOT, and the vessel somebody is aboard is `insideVesselId` or
   * `attachedVesselId`. While somebody on foot has the map open these are of their own head: they hear on where they stand.
   * For `kind: 'map'` with a vessel in view the audio engine ignores position, orientation and
   * `ambientPressure`: a map camera is 100 km or more away in vacuum, so the engine places a map listener where
   * the last outside flight camera of the followed vessel was (with that camera's attachment), in that vessel's
   * air; before any outside camera was seen it uses the stand-in position of the audio mix data. Producers need
   * no special case.
   */
  positionVes: Vec3;
  /** Listener forward and up in the axes of `positionVes` (for panning). */
  forwardVes: Vec3;
  upVes: Vec3;
  /**
   * Ambient static pressure at the listener, Pa (0 in vacuum: airborne sound cannot reach it). For
   * `kind: 'interior'` this is the static pressure OUTSIDE the hull at the listener, not the cabin pressure:
   * it scales the airborne path that reaches the cabin through the hull; cabin sounds always have cabin air.
   */
  ambientPressure: number;
}

export interface AudioFrame {
  snapshot: SimSnapshot;
  listener: AudioListener;
  realDt: number;
  /** Current time-warp factor; continuous sounds fade out above physics warp. */
  warpFactor: number;
  paused: boolean;
}

/** Levels measured by analysers on each bus, for automated tests (window.__test.audio()). */
export interface AudioProbe {
  state: AudioContextState | 'uninitialised';
  sampleRate: number;
  buses: Record<AudioBusName, { rms: number; peak: number; low: number; mid: number; high: number }>;
  /** Sound assets decoded so far / listed. */
  assetsLoaded: number;
  assetsTotal: number;
  activeVoices: number;
}

export interface AudioEngine {
  /**
   * Build the graph; a sound is loaded when it is first wanted. Sound definitions come from defs.sections ('audio/...').
   * Safe to call before a user gesture (context starts suspended).
   */
  init(defs: DefLibrary, assetsUrl: string): Promise<void>;
  /** Resume the AudioContext; call from the first real user gesture. */
  resume(): Promise<void>;
  update(frame: AudioFrame): void;
  setMasterVolume(volume: number): void;
  probe(): AudioProbe;
  dispose(): void;
}
