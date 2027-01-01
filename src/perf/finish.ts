/** The end of a test, whichever way it came: what was found in words, the report as it would be sent, and the button that sends it. */
import { reportText, type PerfReport } from '@/core/perf/report';
import { adviceOf, sceneLine, settingName } from './advice';
import { mark, type Button, type PerfScreen } from './screen';
import { sendReport, type Shelf } from './send';

const ENDED: Record<NonNullable<PerfReport['ended']>, string> = { whole: 'The test is finished.', cancelled: 'You stopped the test. This is what it had found by then.', time: 'The test is finished. It left out some scenes to keep to its time.', broken: 'The test could not go on.' };

export interface Ending {
  screen: PerfScreen;
  shelf: Shelf;
  report: PerfReport;
  /** The server's address; null: there is none. */
  api: string | null;
  /** What a scene is called. */
  name(id: string): string;
  /** An operator's link whose key holds: it goes without a press. */
  unasked: boolean;
  close: Button | null;
}

export function summaryOf(r: PerfReport, name: (id: string) => string): string[] {
  const out = r.at !== null ? [`The page ended before the test did, while it was busy with this: ${r.at}.`] : [ENDED[r.ended ?? 'whole']];
  if (r.rounds.some((x) => x.scenes.length > 0)) out.push(adviceOf(r).join('\n'));
  for (const round of r.rounds) if (round.scenes.length > 0) out.push([`${settingName(round)}${round.own ? ', your own setting' : ''}`, ...round.scenes.map((s) => sceneLine(s, name(s.id))), ...(round.again ? [sceneLine(round.again, `${name(round.again.id)}, once more`)] : [])].join('\n'));
  return out;
}

/**
 * Shows it, and resolves when it was sent or sending was given up; a report that waits for a press resolves when it is shown.
 * True: the server could not take it just now, and may later.
 */
export async function finish(o: Ending): Promise<boolean> {
  const { screen, shelf, report, api } = o;
  const text = reportText(report);
  const words = summaryOf(report, o.name);
  let said = '';
  const show = (send: Button | null): void => {
    const copy: Button = { text: 'Copy', plain: true, press: () => void navigator.clipboard?.writeText(text).then(() => screen.say('Copied.'), () => undefined) };
    screen.show({
      title: 'Performance test',
      words: [...(said ? [said] : []), ...words],
      quiet: ['The report below is exactly what is sent: this device, this browser and how the scenes ran. No name, no account, no address and no place in the world is in it.', o.unasked ? 'The link of this page sends it by itself.' : 'Nothing is sent before you press the button.'],
      text,
      buttons: [...(send ? [send] : []), copy, ...(o.close ? [o.close] : [])],
      ...(o.close ? { leave: o.close.press } : {}),
    });
  };
  const send = async (): Promise<boolean> => {
    mark('sending', report.id);
    screen.say('Sending the report.');
    const r = await sendReport(api, report.id, text);
    if (r.ok) {
      shelf.clear();
      said = 'The report was sent. Thank you.';
      show(null);
      mark('sent', report.id);
      return false;
    }
    said = `The report was not sent. ${r.why}`;
    show(button('Try again'));
    mark('unsent', report.id);
    return r.again;
  };
  const button = (words: string): Button => ({ text: words, press: () => void send() });
  show(button('Send report'));
  mark('finished', report.id);
  return o.unasked ? send() : false;
}
