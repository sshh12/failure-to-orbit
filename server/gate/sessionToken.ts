/**
 * A SESSION'S TOKEN CARRIES ITS ACCOUNT before the dot, so that whoever holds a token known to stand (the publisher)
 * can count by account. The account is public; the secret is what follows it.
 */
import { randomBytes } from 'node:crypto';

export const sessionToken = (accountId: string): string => `${accountId}.${randomBytes(18).toString('base64url')}`;

export const accountOfToken = (token: string): string => token.slice(0, Math.max(0, token.lastIndexOf('.')));
