/**
 * The identity screen (frontend-ux 5.4; ARCHITECTURE 25, decision 47): on the first Play, before the lobby, the
 * player picks a callsign in one field (checked by the account service 300 ms after the last key; GENERATE asks
 * the service for one) and then sees the recovery code, with copy and download. Everything about what a
 * callsign may be is the service's (`IdentityHost.check` and its words); the screen only shows the answer.
 *
 * THE RECOVERY CODE CANNOT BE LOST BY A KEY (lead decision 3 of the fix round). From the moment the account is
 * being created until the player confirms "I have saved it" the menu is LOCKED (`ShellMachine` lock 'identity'):
 * no tab, no Back, no banner action and no key leaves the card. Until that confirmation the code stays in the
 * flow, and Play leads back to it (`needsIdentity`). On the confirmation it is cleared from the flow and from the
 * DOM, and the blob of a download is revoked.
 *
 * The flow's state lives across rebuilds in an `IdentityFlow` the shell keeps: choose -> creating -> shown.
 */
import { el, focusable, playerText, scrollBox, setText } from './dom/kit';
import { button, primary, titles, type ScreenCtx, type ScreenView } from './screens';
import type { CallsignCheck, IdentityHost } from './types';

/** Seconds of no typing before the callsign is checked. */
const CHECK_AFTER_S = 0.3;
/** Longest callsign the field takes (what a callsign may be is the service's rule; this only bounds the field). */
const CALLSIGN_FIELD_MAX = 32;

export interface IdentityFlow {
  phase: 'choose' | 'creating' | 'shown';
  name: string;
  /** The service's answer for `checkedName`; null while none (or checking, or the check failed). */
  check: CallsignCheck | null;
  checkedName: string;
  checking: boolean;
  /** When the name last changed (performance.now ms); the check waits CHECK_AFTER_S after it. */
  typedAt: number;
  /** The code, from the moment the service states it until the player confirms it is saved; null otherwise. */
  recoveryCode: string | null;
  /**
   * Where the code came from: the account's creation, a recovery (the code that was typed is used up: this is the
   * one that works now, ARCHITECTURE 25) or a new code asked for in Settings (the old one stopped working).
   */
  why: 'created' | 'recovered' | 'renewed';
  error: string | null;
}

export const newIdentityFlow = (): IdentityFlow => ({ phase: 'choose', name: '', check: null, checkedName: '', checking: false, typedAt: 0, recoveryCode: null, why: 'created', error: null });

/** The flow of a code that replaces one (after a recovery, or a new code from Settings): shown and held exactly as at creation. */
export const replacedCodeFlow = (recoveryCode: string, why: 'recovered' | 'renewed'): IdentityFlow => ({ ...newIdentityFlow(), phase: 'shown', recoveryCode, why });

/**
 * True when Play must pass through the identity screen first: a page with the seam and no callsign yet, or a
 * recovery code that has been shown and not yet confirmed as saved.
 */
export const needsIdentity = (host: IdentityHost | null, flow: IdentityFlow | null = null): boolean => host !== null && (host.callsign() === null || (flow !== null && flow.recoveryCode !== null));

/** True while the flow must hold the menu: the account is being created, or its code waits for the confirmation. */
export const identityLocked = (flow: IdentityFlow): boolean => flow.phase === 'creating' || flow.recoveryCode !== null;

export function identityScreen(ctx: ScreenCtx, host: IdentityHost, flow: IdentityFlow, done: () => void): ScreenView {
  return flow.recoveryCode !== null ? recoveryView(ctx, host, flow, done) : chooseView(ctx, host, flow);
}

function chooseView(ctx: ScreenCtx, host: IdentityHost, flow: IdentityFlow): ScreenView {
  const field = el('input', 'sh-field sh-upper');
  field.value = flow.name;
  field.maxLength = CALLSIGN_FIELD_MAX;
  field.spellcheck = false;
  field.autocomplete = 'off';
  field.dataset['focus'] = 'callsign';
  field.setAttribute('aria-label', 'Callsign');
  const verdict = el('div', 'sh-verdict');
  verdict.dataset['testid'] = 'callsign-verdict';
  verdict.setAttribute('aria-live', 'polite');
  const setName = (name: string): void => {
    flow.name = name;
    field.value = name;
    flow.typedAt = performance.now() - CHECK_AFTER_S * 1000;
    flow.check = null;
    flow.checkedName = '';
    flow.error = null;
    paint();
  };
  field.addEventListener('input', () => {
    flow.name = field.value;
    flow.typedAt = performance.now();
    flow.check = null;
    flow.checkedName = '';
    flow.error = null;
    paint();
  });
  const generate = button('callsign-generate', 'Suggest one', () => setName(host.generate()));
  const create = (): void => {
    const name = flow.name.trim();
    if (!(flow.check?.status === 'available' && flow.checkedName === name) || flow.phase !== 'choose') return;
    flow.phase = 'creating';
    flow.error = null;
    // From here no key leaves the screen until the code is confirmed as saved.
    ctx.send({ type: 'lock', name: 'identity' });
    paint();
    host.create(name).then(
      (r) => {
        flow.recoveryCode = r.recoveryCode;
        flow.phase = 'shown';
        ctx.rebuild();
      },
      (e: unknown) => {
        flow.phase = 'choose';
        flow.error = `The callsign could not be taken: ${e instanceof Error ? e.message : String(e)}`;
        ctx.send({ type: 'unlock' });
        paint();
      },
    );
  };
  const confirm = primary('callsign-confirm', 'Fly with this callsign', '', create, ctx.deps.keys.label('Enter'));
  const paint = (): void => {
    const name = flow.name.trim();
    const c = flow.checkedName === name ? flow.check : null;
    verdict.replaceChildren();
    verdict.className = 'sh-verdict';
    if (flow.error) {
      verdict.classList.add('sh-alert');
      verdict.append(playerText(flow.error, 200));
    } else if (!name) verdict.append('');
    else if (flow.checking || (!c && flow.checkedName !== name)) verdict.append('Checking…');
    else if (!c) verdict.append('');
    else if (c.status === 'available') {
      verdict.classList.add('sh-ok');
      verdict.append('✓ ', playerText(name.toUpperCase(), CALLSIGN_FIELD_MAX), ' is free');
    } else if (c.status === 'taken') {
      verdict.append(playerText(name.toUpperCase(), CALLSIGN_FIELD_MAX), ' is taken. Free ones like it:');
      // The suggestions are the service's strings: text nodes, each a control of its own.
      c.suggestions.slice(0, 4).forEach((s, i) => {
        const b = button(`callsign-suggest-${i}`, '', () => setName(s));
        b.append(playerText(s, CALLSIGN_FIELD_MAX));
        b.dataset['suggestion'] = s;
        verdict.append(b);
      });
    } else {
      verdict.classList.add('sh-warn');
      verdict.append('A callsign is ', playerText(c.reason, 120), '.');
    }
    const ok = c?.status === 'available' && flow.phase === 'choose';
    confirm.root.setAttribute('aria-disabled', String(!ok));
    setText(confirm.text, flow.phase === 'creating' ? 'Creating your callsign…' : ok ? `Fly as ${name.toUpperCase()}` : 'Fly with this callsign');
    setText(confirm.sub, ok ? 'No sign-up, no email' : flow.phase === 'creating' ? 'One moment' : 'Pick a callsign that is free');
  };
  const live = (): void => {
    const name = flow.name.trim();
    // One check per name: an answer or a failure both settle it (a failed check is not retried until the name changes).
    if (flow.phase !== 'choose' || !name || flow.checking || flow.checkedName === name) return;
    if (performance.now() - flow.typedAt < CHECK_AFTER_S * 1000) return;
    flow.checking = true;
    paint();
    host.check(name).then(
      (r) => {
        flow.checking = false;
        if (flow.name.trim() !== name) return;
        flow.checkedName = name;
        flow.check = r;
        paint();
      },
      (e: unknown) => {
        flow.checking = false;
        if (flow.name.trim() !== name) return;
        flow.checkedName = name;
        flow.check = null;
        flow.error = `The callsign could not be checked (${e instanceof Error ? e.message : String(e)}). Change it to try again.`;
        paint();
      },
    );
  };
  const body = scrollBox(
    'identity',
    el('label', 'sh-fieldset', el('span', 'sh-label', 'Callsign'), el('div', 'sh-fieldrow', field, generate)),
    verdict,
    el('p', 'sh-body sh-dim', playerText(`${host.rule()}.`, 160), ' Everyone sees it above your craft.'),
    el('p', 'sh-body sh-dim', 'No sign-up, no email. This browser holds the key that is you.'),
  );
  const main = el('div', 'sh-rail-body', titles('Choose a callsign', 'Before your first launch'), body);
  main.dataset['testid'] = 'identity';
  paint();
  return {
    main,
    foot: confirm.root,
    chrome: 'frame',
    bar: 'none',
    // F and the letters type into the field: the bar states only the keys that act here.
    prompts: () => (flow.phase === 'creating' ? [] : [{ action: 'menu:activate', text: 'Confirm' }, { action: 'menu:back', text: 'Back' }]),
    actions: {
      'menu:activate': () => {
        const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset['focus'] : undefined;
        // Enter in the field (or on the confirm button) confirms; on another control it activates that control.
        if (focused !== undefined && focused !== 'callsign' && focused !== 'callsign-confirm') return false;
        create();
        return true;
      },
    },
    focus: 'callsign',
    hero: () => ({ subject: 'earth' }),
    key: () => flow.phase === 'shown' ? 'shown' : 'choose',
    live,
  };
}

function recoveryView(ctx: ScreenCtx, host: IdentityHost, flow: IdentityFlow, done: () => void): ScreenView {
  const callsign = host.callsign() ?? flow.name.trim().toUpperCase();
  const codeNode = el('div', 'sh-code', flow.recoveryCode ?? '');
  codeNode.dataset['testid'] = 'recovery-code';
  const said = el('span', 'sh-body sh-dim', '');
  let blobUrl: string | null = null;
  const copy = button('recovery-copy', 'Copy', () => {
    const code = flow.recoveryCode;
    if (code === null) return;
    const refused = (): void => void setText(said, 'The browser refused the clipboard. Write the code down.');
    if (!navigator.clipboard) refused();
    else void navigator.clipboard.writeText(code).then(() => void setText(said, 'Copied.'), refused);
  });
  const download = button('recovery-download', 'Save as a file', () => {
    const code = flow.recoveryCode;
    if (code === null) return;
    if (blobUrl !== null) URL.revokeObjectURL(blobUrl);
    blobUrl = URL.createObjectURL(new Blob([`Failure to Orbit recovery code for ${callsign}\n${code}\n`], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = `failure-to-orbit-${callsign.toLowerCase().replace(/[^a-z0-9-]/g, '')}-recovery.txt`;
    a.click();
    setText(said, 'Saved to your downloads.');
  });
  const saved = primary('recovery-saved', 'I have saved it', flow.why === 'created' ? 'On to the hangar' : 'Back to Settings', () => {
    // Confirmed: the code leaves the memory and the page before anything else happens.
    flow.recoveryCode = null;
    codeNode.textContent = '';
    if (blobUrl !== null) URL.revokeObjectURL(blobUrl);
    blobUrl = null;
    done();
  }, ctx.deps.keys.label('Enter'));
  const body = scrollBox(
    'recovery',
    codeNode,
    el('div', 'sh-btns', copy, download, said),
    el('p', 'sh-body', 'If this browser forgets you (cleared data, a private window), this code is the only way back to ', playerText(callsign, CALLSIGN_FIELD_MAX), ' and your ships.'),
    // A code that replaces one: say plainly that the old one is dead (the player may still hold it on paper).
    ...(flow.why === 'recovered' ? [el('p', 'sh-body', 'The code you typed is used up and no longer works. This is the one that works from now on.')] : flow.why === 'renewed' ? [el('p', 'sh-body', 'The code you saved before no longer works. This is the one that works from now on.')] : []),
    el('p', 'sh-body sh-dim', 'We cannot recover it for you. It is shown until you confirm below, and never again.'),
  );
  const main = el('div', 'sh-rail-body', titles(flow.why === 'created' ? 'Save your recovery code' : 'Save your new recovery code', el('span', '', flow.why === 'recovered' ? 'Welcome back, ' : flow.why === 'renewed' ? 'For ' : 'Welcome, ', playerText(callsign, CALLSIGN_FIELD_MAX))), body);
  main.dataset['testid'] = 'recovery';
  return {
    main,
    foot: saved.root,
    chrome: 'frame',
    bar: 'none',
    prompts: () => [{ action: 'menu:activate', text: 'Select' }],
    // Nothing but the confirmation leaves this card (the machine's lock refuses every other event too).
    actions: { 'menu:back': () => true, 'menu:prevTab': () => true, 'menu:nextTab': () => true, 'menu:secondary': () => true, 'menu:edit': () => true, 'menu:remove': () => true },
    focus: 'recovery-saved',
    hero: () => ({ subject: 'earth' }),
    key: () => 'shown',
  };
}

export { focusable };
