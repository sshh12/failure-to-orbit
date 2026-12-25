import type { ServerMessage } from '@/core/contracts/wire';

/**
 * What one part of the session does with the messages it is about: one object a file (./people.ts, ./frames.ts,
 * ./view.ts, ../net/near.ts, ../net/documents.ts). No two files take the same message.
 */
export type Handlers = { readonly [T in ServerMessage['type']]?: (m: Extract<ServerMessage, { type: T }>) => void };

/** Hands a message to whoever takes it; false: nobody does. */
export function handOver(handlers: Handlers, m: ServerMessage): boolean {
  const take = handlers[m.type] as ((m: ServerMessage) => void) | undefined;
  take?.(m);
  return take !== undefined;
}
