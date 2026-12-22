/**
 * The role contract of the program entry. One Node program starts the roles that ROLES
 * names, each from the entry the role manifest gives (deploy/roles/manifest.ts), and hands each the shared
 * services: the logger, the egress meter, the build identity, the HTTP router of the process and, where the
 * packs credential is configured, the pack-list service. server/ never imports deploy/: its roles receive
 * these services through this interface, which the entry fills.
 */
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import type { EgressMeter } from './egress';
import type { Logger } from './log';
import type { PackListService } from '../packs/packList';

/** A request handler of the process's one HTTP server; returns true when it answered. */
export type RouteHandler = (req: http.IncomingMessage, res: http.ServerResponse) => boolean | Promise<boolean>;

export interface RouteOptions {
  /**
   * The paths whose response bytes the handler meters itself (admission against a route of its own, such as
   * the mirror's). Every other response of the process is metered by the program entry against the `public`
   * budget (2 GB a day; then 429).
   */
  metered?: (path: string) => boolean;
}

/** The handler of an `upgrade` request (a WebSocket) of the process's one HTTP server: the socket is its own from the call on. */
export type UpgradeHandler = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void;

export interface HttpRouter {
  /** Handlers run in the order roles add them; the first that answers wins. */
  add(handler: RouteHandler, options?: RouteOptions): void;
  /**
   * ONE handler for `upgrade` requests on `path` (the path alone, exactly; a query is not part of it): how a
   * role accepts WebSockets on the process's one port (16.1: the gateway of `game` on its main thread). A second
   * handler for a path is an error of the wiring and throws; an upgrade request on a path nobody registered is
   * answered 404 and its socket closed. The program entry always provides it; it is optional in the type only
   * so that a router made by hand for a role that takes no sockets (a test's) need not carry it.
   */
  upgrade?(path: string, handler: UpgradeHandler): void;
  /** The port the process listens on (null for a job that serves nothing). */
  port: number | null;
}

/** The upgrade handlers of one HTTP server, by path: what `HttpRouter.upgrade` fills and the server's `upgrade` event asks. */
export class UpgradeTable {
  private readonly byPath = new Map<string, UpgradeHandler>();

  add(path: string, handler: UpgradeHandler): void {
    if (this.byPath.has(path)) throw new Error(`upgrade: the path "${path}" already has a handler (one per path)`);
    this.byPath.set(path, handler);
  }

  /** Hand the request to the handler of its path; without one, answer 404, close the socket and return false. */
  dispatch(req: http.IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const handler = this.byPath.get((req.url ?? '/').split('?')[0]!);
    if (!handler) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return false;
    }
    handler(req, socket, head);
    return true;
  }
}

export interface BuildIdentity {
  /** Hash of the Node image digest and the server bundle hash (or `host-<bundle hash>` outside the image). */
  buildId: string;
  nodeImageDigest: string | null;
  bundleHash: string | null;
  /** Commit the image was built from, when the build recorded it. */
  commit: string | null;
}

export interface RoleContext {
  name: string;
  env: Record<string, string | undefined>;
  log: Logger;
  egress: EgressMeter;
  build: BuildIdentity;
  http: HttpRouter;
  services: { packList: PackListService | null };
}

export interface RoleHealth {
  /** Fit to stand where it stands (the platform's health check, `/healthz`). */
  ok: boolean;
  /** Serving now (`/readyz`; review 2 of server-persistence, finding 5 (b)). Absent: the same as `ok`. */
  ready?: boolean;
  /** The role's state and the seconds it has stood in it, where it has states (server/health.ts). */
  state?: string;
  forS?: number;
  detail?: Record<string, unknown>;
}

export interface RoleHandle {
  health(): RoleHealth;
  /**
   * Graceful stop: on SIGTERM (Railway) or the local stack's stop message (Windows cannot deliver SIGTERM to
   * another process). `deadlineMs` is when the platform will kill the process.
   */
  drain(reason: string, deadlineMs: number): Promise<void>;
  /** The role's own end for a fault the entry caught (an uncaught exception or rejection: deploy/fault.ts), where it has one. */
  fault?(why: string, fields: Record<string, unknown>): void;
}

export interface RoleModule {
  /** `service` roles serve until stopped; a `job` role runs once and its result is the process's exit code. */
  kind: 'service' | 'job';
  start(ctx: RoleContext): Promise<RoleHandle & { done?: Promise<number> }>;
}
