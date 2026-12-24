/** A client's end of a socket to the real `Gateway`: what it says, what it was sent, and how it was closed. */
import type { ClientMessage, ServerMessage } from '@/core/contracts/wire';
import { decodeFrame, encodeFrame, HandleTableIn } from '@/net';

export function fakeSocket() {
  const handlers: Record<string, (...a: unknown[]) => void> = {};
  const handles = new HandleTableIn();
  const s = {
    readyState: 1,
    bufferedAmount: 0,
    binaryType: 'nodebuffer',
    sent: [] as ServerMessage[],
    closed: null as { code?: number; reason?: string } | null,
    say: (...m: ClientMessage[]): void => handlers.message!(Buffer.from(encodeFrame(m)), true),
    send: (data: Uint8Array): void => {
      const d = decodeFrame(new Uint8Array(data), { source: 'server', handles });
      if (d.ok) s.sent.push(...(d.messages as ServerMessage[]));
    },
    close: (code?: number, reason?: string): void => {
      s.closed = { code, reason };
      s.readyState = 3;
      handlers.close?.(code ?? 1000, Buffer.from(reason ?? ''));
    },
    terminate: (): void => {
      s.closed = { code: -1, reason: 'terminated' };
      s.readyState = 3;
      handlers.close?.(1006, Buffer.alloc(0));
    },
    on: (event: string, fn: (...a: never[]) => void): void => {
      handlers[event] = fn as (...a: unknown[]) => void;
    },
  };
  return s;
}
