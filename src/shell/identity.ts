/**
 * The identity screen: on the first Play the player picks a callsign in one field, prefilled with a suggestion, and
 * goes straight on. What a callsign may be is the service's word (`IdentityHost.check`); the screen shows the answer.
 *
 * THE RECOVERY CODE is not in the way: it is offered once after a flight, Settings > Callsign makes one whenever the
 * player asks, and this module shows it. A shown code cannot be lost by a key: the menu is locked (`ShellMachine` lock 'identity') until the
 * player confirms "I have saved it", and the code then leaves the flow, the DOM and a download's blob.
 *
 * The flow's state lives across rebuilds in an `IdentityFlow` the shell keeps: choose -> creating -> done, or shown.
 */
import { el, focusable, playerText, scrollBox, setText } from './dom/kit';
import { button, primary, titles, type ScreenCtx, type ScreenView } from './screens';
import type { CallsignCheck, IdentityHost } from './types';

/** Seconds of no typing before the callsign is checked. */
const CHECK_AFTER_S = 0.3;
/** Longest callsign the field takes (what a callsign may be is the service's rule; this only bounds the field). */
const CALLSIGN_FIELD_MAX = 32;

export interface IdentityFlow {
  phase: 'choose' | 'creating' | 'done' | 'shown';
  name: string;
  /** The service's answer for `checkedName`; null while none (or checking, or the check failed). */
  check: CallsignCheck | null;
  checkedName: string;
  checking: boolean;
  /** When the name last changed (performance.now ms); the check waits CHECK_AFTER_S after it. */
  typedAt: number;
  /** The name was confirmed before its check had answered: it goes on by itself when it is free. */
  confirmed: boolean;
  /** A code that was asked for, until the player confirms it is saved; null otherwise. */
  recoveryCode: string | null;
  /** Where the code came from: a recovery used up the typed one, or a new one was asked for in Settings. */
  why: 'recovered' | 'renewed';
  error: string | null;
}

export const newIdentityFlow = (): IdentityFlow => ({ phase: 'choose', name: '', check: null, checkedName: '', checking: false, typedAt: 0, confirmed: false, recoveryCode: null, why: 'renewed', error: null });

/** The flow of a code that replaces one (after a recovery, or a new code from Settings). */
export const replacedCodeFlow = (recoveryCode: string, why: 'recovered' | 'renewed'): IdentityFlow => ({ ...newIdentityFlow(), phase: 'shown', recoveryCode, why });

/**
 * True when Play must pass through the identity screen first: a page with the seam and no callsign yet, or a
 * recovery code that has been shown and not yet confirmed as saved.
 */
export const needsIdentity = (host: IdentityHost | null, flow: IdentityFlow | null = null): boolean => host !== null && (host.callsign() === null || (flow !== null && flow.recoveryCode !== null));

/** True while the flow must hold the menu: the account is being created, or its code waits for the confirmation. */
export const identityLocked = (flow: IdentityFlow): boolean => flow.phase === 'creating' || flow.recoveryCode !== null;

export function identityScreen(ctx: ScreenCtx, host: IdentityHost, flow: IdentityFlow, done: () => void): ScreenView {
  if (flow.recoveryCode !== null) return recoveryView(ctx, host, flow, done);
  if (flow.phase === 'choose' && flow.name === '' && flow.typedAt === 0) flow.name = host.generate();
  return chooseView(ctx, host, flow, done);
}

/** The choice of a callsign, whatever page shows it: a name is checked once it stands still, and made when it is confirmed. */
export interface CallsignChoice {
  /** The name in the field is another; `typed`: by hand, so its check waits for the next letter. */
  set(name: string, typed?: boolean): void;
  /** Make it: at once when it is known to be free, else as soon as its check says so. */
  confirm(): void;
  /** The check, when it is due (at the text clock). */
  live(): void;
}

/** `paint`: the flow has changed; `done`: the callsign is made. */
export function callsignChoice(ctx: ScreenCtx, host: IdentityHost, flow: IdentityFlow, paint: () => void, done: () => void): CallsignChoice {
  const set = (name: string, typed = false): void => {
    flow.name = name;
    flow.typedAt = performance.now() - (typed ? 0 : CHECK_AFTER_S * 1000);
    flow.check = null;
    flow.checkedName = '';
    flow.confirmed = false;
    flow.error = null;
    paint();
  };
  const confirm = (): void => {
    const name = flow.name.trim();
    if (flow.phase !== 'choose' || !name) return;
    if (flow.checkedName !== name) {
      flow.confirmed = true;
      flow.typedAt = -Infinity;
      live();
      return;
    }
    flow.confirmed = false;
    if (flow.check?.status !== 'available') return;
    flow.phase = 'creating';
    flow.error = null;
    // No key leaves the screen while the account is being made.
    ctx.send({ type: 'lock', name: 'identity' });
    paint();
    host.create(name).then(
      () => {
        flow.phase = 'done';
        done();
      },
      (e: unknown) => {
        flow.phase = 'choose';
        // (The service's own words: it knows what is taken, reserved or not allowed.)
        const reason = e instanceof Error ? e.message : String(e);
        flow.error = /[.!?]$/.test(reason) ? reason : `${reason}.`;
        ctx.send({ type: 'unlock' });
        paint();
      },
    );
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
        if (flow.confirmed) confirm();
      },
      (e: unknown) => {
        flow.checking = false;
        if (flow.name.trim() !== name) return;
        flow.checkedName = name;
        flow.check = null;
        flow.confirmed = false;
        flow.error = `The callsign could not be checked (${e instanceof Error ? e.message : String(e)}). Change it to try again.`;
        paint();
      },
    );
  };
  return { set, confirm, live };
}

/** The field and what the service says of the name in it. */
export function callsignField(flow: IdentityFlow, choice: CallsignChoice): { field: HTMLInputElement; verdict: HTMLElement; paint(): void } {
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
  field.addEventListener('input', () => choice.set(field.value, true));
  const paint = (): void => {
    if (field.value !== flow.name) field.value = flow.name;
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
      verdict.append('✓ ', playerText(name.toUpperCase(), CALLSIGN_FIELD_MAX));
    } else if (c.status === 'taken') {
      verdict.append(playerText(name.toUpperCase(), CALLSIGN_FIELD_MAX), ' is taken. Free ones like it:');
      // The suggestions are the service's strings: text nodes, each a control of its own.
      c.suggestions.slice(0, 4).forEach((s, i) => {
        const b = button(`callsign-suggest-${i}`, '', () => choice.set(s));
        b.append(playerText(s, CALLSIGN_FIELD_MAX));
        b.dataset['suggestion'] = s;
        verdict.append(b);
      });
    } else {
      verdict.classList.add('sh-warn');
      verdict.append('A callsign is ', playerText(c.reason, 120), '.');
    }
  };
  return { field, verdict, paint };
}

/** A press on the button that makes the callsign counts: it is free, or its check is still out. */
export const callsignReady = (flow: IdentityFlow): boolean => {
  const name = flow.name.trim();
  return flow.phase === 'choose' && name !== '' && (flow.checkedName !== name || flow.check?.status === 'available');
};

function chooseView(ctx: ScreenCtx, host: IdentityHost, flow: IdentityFlow, done: () => void): ScreenView {
  const choice = callsignChoice(ctx, host, flow, () => paint(), done);
  const { field, verdict, paint: paintField } = callsignField(flow, choice);
  const generate = button('callsign-generate', 'Suggest one', () => choice.set(host.generate()));
  const confirm = primary('callsign-confirm', 'Fly with this callsign', '', choice.confirm, ctx.deps.keys.label('Enter'));
  const paint = (): void => {
    paintField();
    const name = flow.name.trim();
    const ok = flow.phase === 'choose' && flow.checkedName === name && flow.check?.status === 'available';
    confirm.root.setAttribute('aria-disabled', String(!callsignReady(flow)));
    setText(confirm.text, flow.phase === 'creating' ? 'Creating your callsign…' : ok ? `Fly as ${name.toUpperCase()}` : 'Fly with this callsign');
    setText(confirm.sub, flow.phase === 'creating' || flow.confirmed ? 'One moment' : 'No sign-up, no email');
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
    // (Going back takes back a press that still waited for the check.)
    actions: {
      'menu:back': () => {
        flow.confirmed = false;
        return false;
      },
    },
    focus: 'callsign',
    hero: () => ({ subject: 'earth' }),
    key: () => 'choose',
    live: choice.live,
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
  const saved = primary('recovery-saved', 'I have saved it', 'Back to the menu', () => {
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
    el('p', 'sh-body', flow.why === 'recovered' ? 'The code you typed is used up and no longer works. This is the one that works from now on.' : 'A code you saved before no longer works. This is the one that works from now on.'),
    el('p', 'sh-body sh-dim', 'We cannot recover it for you. It is shown until you confirm below, and never again.'),
  );
  const main = el('div', 'sh-rail-body', titles('Save your recovery code', el('span', '', flow.why === 'recovered' ? 'Welcome back, ' : 'For ', playerText(callsign, CALLSIGN_FIELD_MAX))), body);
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
