/**
 * The identity screen: on the first Play the player picks a callsign in one field, prefilled with a suggestion, and
 * goes straight on. What a callsign may be is the service's word (`IdentityHost.check`); the screen shows the answer.
 *
 * The flow's state lives across rebuilds in an `IdentityFlow` the shell keeps: choose -> creating -> done.
 */
import { el, focusable, playerText, scrollBox, setText } from './dom/kit';
import { button, primary, titles, type ScreenCtx, type ScreenView } from './screens';
import type { CallsignCheck, IdentityHost } from './types';

/** Seconds of no typing before the callsign is checked. */
const CHECK_AFTER_S = 0.3;
/** Longest callsign the field takes (what a callsign may be is the service's rule; this only bounds the field). */
const CALLSIGN_FIELD_MAX = 32;
/** Said wherever a callsign is chosen or shown: nothing brings back a pilot whose browser has forgotten them. */
export const PILOT_LIVES = 'Your pilot lives in this browser: if you clear its data, they and their ships are gone for good.';

export interface IdentityFlow {
  phase: 'choose' | 'creating' | 'done';
  name: string;
  /** The service's answer for `checkedName`; null while none (or checking, or the check failed). */
  check: CallsignCheck | null;
  checkedName: string;
  checking: boolean;
  /** When the name last changed (performance.now ms); the check waits CHECK_AFTER_S after it. */
  typedAt: number;
  /** The name was confirmed before its check had answered: it goes on by itself when it is free. */
  confirmed: boolean;
  error: string | null;
}

export const newIdentityFlow = (): IdentityFlow => ({ phase: 'choose', name: '', check: null, checkedName: '', checking: false, typedAt: 0, confirmed: false, error: null });

/** True when Play must pass through the identity screen first: a page with the seam and no callsign yet. */
export const needsIdentity = (host: IdentityHost | null): boolean => host !== null && host.callsign() === null;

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

export function identityScreen(ctx: ScreenCtx, host: IdentityHost, flow: IdentityFlow, done: () => void): ScreenView {
  if (flow.phase === 'choose' && flow.name === '' && flow.typedAt === 0) flow.name = host.generate();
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
    el('p', 'sh-body sh-dim', PILOT_LIVES),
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

export { focusable };
