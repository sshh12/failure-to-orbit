import { formatDuration } from '../../format';
import type { Reading } from '../registry';

/** A time that runs out: amber in its last quarter of an hour, red in its last five minutes. */
export const leftText = (seconds: number): Reading => ({ value: formatDuration(seconds), ...(seconds < 300 ? { tone: 'warning' as const } : seconds < 900 ? { tone: 'caution' as const } : {}) });
