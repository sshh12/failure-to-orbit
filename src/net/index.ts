/**
 * The wire layer (brief `wire-protocol`): message codec and framing,
 * transports, the session layer for both ends, time sync and the input-margin loop, the latency injector, the
 * downstream budget, the recorder. Imports src/core only; runs unchanged in Chrome, in Node and in a worker.
 * The message TYPES are in src/core/contracts/wire.ts, and in net.ts those that say what they always said.
 */

// Codec and framing.
export { ByteReader, ByteWriter, WireEncodeError, type DecodeError, type DecodeErrorCode, type StringTableIn, type StringTableOut } from './codec/bytes';
export { assembleFrame, decodeDocument, decodeFrame, encodeDocument, encodeFrame, encodeMessage, FrameReader, FrameWriter, MAX_CLIENT_FRAME_MESSAGES, writeMessage, type DecodeOptions, type FrameResult, type FrameSource } from './codec/framing';
export { DocumentStrings, HandleTableIn, HandleTableOut, MAX_HANDLES } from './codec/handles';
export { deltaMatchesKey, farDeltaKey, isControlFrame, MAX_DROP_RANGES, MESSAGE_SPECS, obsoletedKeys, operationRole, randomMessage, specByCode, specOf, supersedeKey, type Delivery, type MessageSpec, type Sender as MessageSender } from './codec/messages';
export { canonicalPoseOp, isCanonicalPoseOp, type OperationRole } from './codec/operations';
export { accessBits, accessOf } from './codec/census';
export { MAX_WANTED } from './codec/things';
export { canonicalConic, canonicalRadius, expandConic } from './codec/census';
export {
  ATT_SCALE,
  dequantizePose,
  makePose,
  NEAR_ATT_SCALE,
  NEAR_COARSE,
  NEAR_FINE,
  nearAttitude,
  nearQuat,
  POS_COARSE,
  POS_FINE,
  quantizePose,
  quatAngle,
  RATE_SCALE,
  VEL_COARSE,
  VEL_FINE,
  fromSupported,
  NEAR_ACC_MAX,
  NEAR_TURN_MAX,
  ofAttitude15,
  ofByte,
  supportedPose,
  toAttitude15,
  toByte,
  type Attitude15,
  type IslandPose,
  type PoseKey,
} from './codec/quant';
export type { HotCodec } from './codec/hot';
export { FRACTION_SCALE, InputAckFrame, InputFrame, IslandDeltaFrame, IslandKeyFrame, KELVIN_SCALE } from './codec/island';
export { NearFrame } from './codec/near';
export { PERSON_MODES } from './codec/people';
export { Gen } from './codec/schema';

// Transports.
export { CLOSE, type CloseInfo, type Transport, type TransportHandler, type TransportState } from './transport/types';
export { createLoopbackPair, type LoopbackTransport } from './transport/loopback';
export { connectWebSocket, nodeWsTransport, webSocketTransport, WS_SERVER_OPTIONS, type WebSocketLike, type WsSocketLike } from './transport/websocket';
export { FrameAssembler, lengthPrefixed, streamTransport, type ByteStreamLike } from './transport/stream';
export { recordsOf, Sender, type SenderOptions, type SenderStats } from './transport/sender';

// Time.
export { ManualScheduler, RealScheduler, type Scheduler, type TimerHandle } from './time/scheduler';
export { addSample, estimateClock, initialLead, leadParams, nextLead, offsetOf, rttOf, stampTick, upAnchorMoved, UP_ANCHOR_TOLERANCE_MS, type LeadParams, type SyncEstimate, type SyncSample } from './time/sync';

// Session layer.
export { ClientSession, FULL_RATES, type LaunchQueueState, type ClientAction, type ClientConfig, type ClientPhase, type ClientRefusal } from './session/client';
export { AccountLimits, budgetOptionsOf, ratesInForce, ServerSession, type AuthResult, type IdentityProof, type ResumeResult, type ServerAction, type ServerConfig, type ServerPhase, type ServerRefusalRecord } from './session/server';
export { ClientDriver, ServerDriver, type ClientDriverOptions, type ServerDriverOptions, type ServerHost } from './session/driver';
export { InputBuffer, InputWindow, type InputBufferStats, type InputDrop } from './session/inputs';
export { BudgetAccount, budgetClassOf, DownstreamBudget, type BudgetClass, type BudgetOptions, type BudgetStats, type OfferInfo, type Released } from './session/budget';
export { backoffMs, PER_SECOND, RateWindow, TimeWindow } from './session/limits';

// Injector.
export { DelayLine, NO_DELAY, roundTripProfile, type DirectionProfile, type InjectorProfile, type ScheduledUnit } from './injector/model';
export { InjectedTransport, injectTransport, type Direction, type InjectorStep, type LoggedUnit } from './injector/injected';
export { parseProfile, pipeWithInjection, type InjectedPipe, type PipeStats } from './injector/proxy';

// Recorder.
export { decodeRecording, encodeRecording, fromHex, recordingTransport, RECORDING_VERSION, replayFrames, StreamRecorder, toHex, type FrameDirection, type RecordedFrame } from './record/recorder';
