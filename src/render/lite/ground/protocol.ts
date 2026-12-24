/** Messages between the lite ground and its workers. A worker is started with the full renderer's `WorkerInit`. */
import type { TileKey } from '@/core/geo/cubeSphere';
import type { WorkerFailure, WorkerInit, WorkerReady } from '../../terrain/workerProtocol';
import type { TileShape } from './tile';

export interface GroundJob {
  type: 'tile';
  id: number;
  bodyId: string;
  tileset: string;
  key: TileKey;
  /** The tile has imagery, or night lights, of its own. */
  image: boolean;
  night: boolean;
  /** Somebody waits for this tile: its bytes are asked for as `first` (TileSource). */
  first: boolean;
}

export interface GroundTile extends TileShape {
  type: 'tile';
  id: number;
  /** The colours, and where there is water (0 land .. 255) with its mip levels; null when not asked for. */
  albedo: ImageBitmap | null;
  water: Uint8Array<ArrayBuffer> | null;
  /** The lights (nightImage.ts); null when not asked for, or dark. */
  night: Uint8Array<ArrayBuffer> | null;
  dark: boolean;
}

export type GroundRequest = WorkerInit | GroundJob;
export type GroundAnswer = GroundTile | WorkerReady | WorkerFailure;
