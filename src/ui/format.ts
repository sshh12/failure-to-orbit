/**
 * Number, unit and time formatters shared by the HUD and the cockpit MFD pages, so the two never disagree.
 * All inputs are SI (m, m/s, s, Pa, W/m^2, kg, rad unless the name says Deg). Output uses a narrow no-break
 * space as the thousands separator and between number and unit, and a true minus sign.
 */

export const NBSP = ' ';
const MINUS = '−';

function group(intDigits: string): string {
  let out = '';
  for (let i = 0; i < intDigits.length; i++) {
    if (i > 0 && (intDigits.length - i) % 3 === 0) out += NBSP;
    out += intDigits[i];
  }
  return out;
}

/** Fixed-point number with grouped thousands and a typographic minus. */
export function formatNumber(x: number, decimals = 0): string {
  if (!Number.isFinite(x)) return '—';
  const s = Math.abs(x).toFixed(decimals);
  const dot = s.indexOf('.');
  const int = dot < 0 ? s : s.slice(0, dot);
  const frac = dot < 0 ? '' : s.slice(dot);
  const negative = x < 0 && Number(s) !== 0;
  return `${negative ? MINUS : ''}${group(int)}${frac}`;
}

/**
 * A length with an SI prefix chosen for readability: m below 10 km (0.1 m precision below 100 m), km below
 * 10,000 km (a `distance` from 1,000 km on without decimals), Mm below 10 million km, Gm above.
 *
 * No unit or precision boundary may sit where a value hovers in flight, or the string flickers between two
 * forms. `altitude` (the current altitude) keeps metres up to 50 km for ascent and landing; no planned orbit
 * or hover is near 50 km (LEO about 185 km, the lunar parking orbit 100 km, the descent orbit 15 x 110 km is
 * crossed in passing), and above it km keep one decimal, so nothing changes form around 100 km either.
 * `apsis` (apoapsis / periapsis) never uses metres from 1 km and keeps one decimal in km below 1,000 km, so Ap and
 * Pe shown side by side share unit and precision and nothing changes form around the 100 km circular orbit; FROM
 * 1,000 KM IT HAS FOUR SIGNIFICANT FIGURES ("6 361 km", "35.79 Mm", "424.4 Mm", "4 495 Mm", "12.34 Gm"): the HUD's
 * plates reserve the width of its longest form (THE PLATES' LAW, src/ui/hud/hudStyles.ts), and the fifth figure of a
 * periapsis 6,361 km under the ground or an apoapsis 400,000 km out is noise. (It read "−6 361.2 km" and ran out of
 * the ORBIT panel: mission-pictures review 2, fault 7.)
 */
export function formatLength(m: number, style: 'distance' | 'altitude' | 'apsis' = 'distance'): string {
  if (!Number.isFinite(m)) return '—';
  const a = Math.abs(m);
  const meterLimit = style === 'altitude' ? 5e4 : style === 'apsis' ? 1e3 : 1e4;
  if (a < meterLimit) return `${formatNumber(m, a < 100 ? 1 : 0)}${NBSP}m`;
  // (999.95 km and on: what one decimal would round to "1 000.0 km".)
  if (style === 'apsis' && a >= 999_950) return fourFigures(m);
  if (a < 1e5 && style === 'distance') return `${formatNumber(m / 1e3, 2)}${NBSP}km`;
  // A ground distance of a thousand kilometres and more is read to the kilometre (a tenth would be noise).
  if (a < 1e6 || (a < 1e7 && style !== 'distance')) return `${formatNumber(m / 1e3, 1)}${NBSP}km`;
  if (a < 1e7) return `${formatNumber(m / 1e3, 0)}${NBSP}km`;
  if (a < 1e10) return `${formatNumber(m / 1e6, a < 1e8 ? 2 : 1)}${NBSP}Mm`;
  return `${formatNumber(m / 1e9, 3)}${NBSP}Gm`;
}

/**
 * A length of 1,000 km or more to four significant figures: whole km below 10,000 km, then Mm and Gm with the
 * decimals that leave four figures ("6 361 km", "35.79 Mm", "424.4 Mm", "4 495 Mm", "12.34 Gm", "1 234 Gm"); from
 * 10,000 Gm on (beyond the planets) whole Gm.
 */
function fourFigures(m: number): string {
  const a = Math.abs(m);
  // Each unit while its rounded value has at most four integer digits (9 999.6 km is "10.00 Mm", not "10 000 km").
  if (Math.round(a / 1e3) < 1e4) return `${formatNumber(m / 1e3, 0)}${NBSP}km`;
  const inMm = Math.round(a / 1e6) < 1e4;
  const unit = inMm ? 'Mm' : 'Gm';
  const scale = inMm ? 1e6 : 1e9;
  const v = a / scale;
  // The decimals that leave four figures, judged on the value as it will be rounded (99.996 Mm reads "100.0 Mm").
  let decimals = v < 100 ? 2 : v < 1000 ? 1 : 0;
  if (decimals > 0 && Number(v.toFixed(decimals)) >= 10 ** (4 - decimals)) decimals--;
  return `${formatNumber(m / scale, decimals)}${NBSP}${unit}`;
}

export const formatAltitude = (m: number): string => formatLength(m, 'altitude');
export const formatDistance = (m: number): string => formatLength(m, 'distance');
/** Apoapsis / periapsis altitude: km or larger from 1 km (a hover or a lift-off reads "16.0 m", not "0.0 km"). */
export const formatApsis = (m: number): string => formatLength(m, 'apsis');

/** Speed in m/s with 0.1 m/s precision. */
export const formatSpeed = (mps: number): string => `${formatNumber(mps, Math.abs(mps) < 1e5 ? 1 : 0)}${NBSP}m/s`;

/**
 * The navball's big speed readout: 0.1 m/s below 10 km/s, whole metres per second above ("10 836 m/s"), and from
 * 100 km/s (a pass close to the Sun) in km/s with one decimal ("612.3 km/s"): the speed window's width holds five
 * digits (the plates' law).
 */
export const formatSpeedReadout = (mps: number): string =>
  Math.abs(mps) >= 99_999.5 ? `${formatNumber(mps / 1e3, 1)}${NBSP}km/s` : `${formatNumber(mps, Math.abs(mps) < 1e4 ? 1 : 0)}${NBSP}m/s`;

/** Below this magnitude (m/s) vertical speed reads as level. */
const LEVEL_SPEED = 0.05;

/**
 * Vertical speed as a signed number: "+12.3 m/s" (climbing), "−4.0 m/s" (descending), "0.0 m/s" (level). The
 * direction is drawn as an icon next to it (`verticalTrend`), never as a font glyph.
 */
export function formatVerticalSpeed(mps: number): string {
  if (!Number.isFinite(mps)) return '—';
  if (Math.abs(mps) < LEVEL_SPEED) return formatSpeed(0);
  return `${mps > 0 ? '+' : MINUS}${formatSpeed(Math.abs(mps))}`;
}

export type VerticalTrend = 'up' | 'down' | 'level';

/** Direction of a vertical speed for its icon (the same threshold as formatVerticalSpeed). */
export const verticalTrend = (mps: number): VerticalTrend => (mps >= LEVEL_SPEED ? 'up' : mps <= -LEVEL_SPEED ? 'down' : 'level');

/** Delta-v in m/s (integer above 100 m/s). */
export const formatDeltaV = (mps: number): string => `${formatNumber(mps, Math.abs(mps) < 100 ? 1 : 0)}${NBSP}m/s`;

/** Clock-style duration: "12:34", "1:02:03", "3d 04:05" (no seconds beyond a day). Negative durations get a minus sign. */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return '—';
  const neg = seconds < 0;
  let s = Math.floor(Math.abs(seconds));
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  const two = (n: number): string => (n < 10 ? `0${n}` : `${n}`);
  let body: string;
  if (d > 0) body = `${d}d${NBSP}${two(h)}:${two(m)}`;
  else if (h > 0) body = `${h}:${two(m)}:${two(s)}`;
  else body = `${m}:${two(s)}`;
  return neg ? `${MINUS}${body}` : body;
}

/** Countdown "T− 12:34" (time until) or "T+ 12:34" (time since, negative input). */
/**
 * Countdown "T− 9:53" / "T+ 0:12"; a day or more away it is read to the hour, "T− 10d 8h" (minutes are noise at
 * that range, and the string keeps to the width of the panels' time column); from 100 days to the day, "T− 123d";
 * from 1,000 days in years, "T− 2.7 y" (one decimal below 100 years, then whole: "T− 123 y"). The longest form is
 * "T− 23:59:59" (the plates' law).
 */
export function formatCountdown(secondsUntil: number): string {
  if (!Number.isFinite(secondsUntil)) return '—';
  const a = Math.abs(secondsUntil);
  const days = Math.floor(a / 86400);
  const years = a / (365.25 * 86400);
  const body =
    days >= 1000
      ? `${formatNumber(years, years < 99.95 ? 1 : 0)}${NBSP}y`
      : days >= 100
        ? `${days}d`
        : days >= 1
          ? `${days}d${NBSP}${Math.floor((a % 86400) / 3600)}h`
          : formatDuration(a);
  return secondsUntil >= 0 ? `T${MINUS}${NBSP}${body}` : `T+${NBSP}${body}`;
}

/**
 * Mission elapsed time, always with hours: "T+ 00:12:34" / "T+ 1d 02:03:04"; from 100 days to the minute, "T+ 123d
 * 04:05" (the clock's row holds "T+ 99d 23:59:59" beside the warp's "×100k": the plates' law).
 */
export function formatMet(seconds: number): string {
  let s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  const two = (n: number): string => (n < 10 ? `0${n}` : `${n}`);
  return `T+${NBSP}${d > 0 ? `${d}d${NBSP}` : ''}${two(h)}:${two(m)}${d >= 100 ? '' : `:${two(s)}`}`;
}

/**
 * A count to an event, clock-style with hours: "T− 00:02:16" (the mission clock before lift-off counts to the launch
 * window); from a day on "T− 1d 02:03:04", and from 100 days to the minute.
 */
export function formatCountTo(secondsUntil: number): string {
  return `T${MINUS}${formatMet(Math.max(0, secondsUntil)).slice(2)}`;
}

/** J2000.0 epoch (2000-01-01T12:00:00, treated as UTC), ms since the Unix epoch. */
const J2000_MS = Date.UTC(2000, 0, 1, 12, 0, 0);

/** Universal time from seconds since J2000: "2028-03-01 14:02:11 UTC". */
export function formatUt(ut: number): string {
  if (!Number.isFinite(ut)) return '—';
  const d = new Date(J2000_MS + Math.floor(ut) * 1000);
  const two = (n: number): string => (n < 10 ? `0${n}` : `${n}`);
  return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} UTC`;
}

export const formatDeg = (deg: number, decimals = 1): string => `${formatNumber(deg, decimals)}°`;
export const formatRadAsDeg = (rad: number, decimals = 1): string => formatDeg((rad * 180) / Math.PI, decimals);

/** Compass bearing "045°" (0..359). */
export function formatBearing(deg: number): string {
  if (!Number.isFinite(deg)) return '—';
  const b = Math.round(((deg % 360) + 360) % 360) % 360;
  return `${b < 10 ? '00' : b < 100 ? '0' : ''}${b}°`;
}

export const formatPercent = (fraction: number): string => (Number.isFinite(fraction) ? `${Math.round(fraction * 100)}${NBSP}%` : '—');

export function formatPressure(pa: number): string {
  if (!Number.isFinite(pa)) return '—';
  if (Math.abs(pa) < 1000) return `${formatNumber(pa, 0)}${NBSP}Pa`;
  return `${formatNumber(pa / 1000, Math.abs(pa) < 1e5 ? 1 : 0)}${NBSP}kPa`;
}

export function formatHeatFlux(wpm2: number): string {
  if (!Number.isFinite(wpm2)) return '—';
  if (Math.abs(wpm2) < 1e6) return `${formatNumber(wpm2 / 1e3, 0)}${NBSP}kW/m²`;
  return `${formatNumber(wpm2 / 1e6, 2)}${NBSP}MW/m²`;
}

/** g load: two decimals below 10 g, one below 100 g ("12.3 g"), whole above (an impact's spike): four figures at most. */
export const formatG = (g: number): string => `${formatNumber(g, Math.abs(g) < 9.995 ? 2 : Math.abs(g) < 99.95 ? 1 : 0)}${NBSP}g`;
/** Mach number: two decimals below Mach 10, one above (an entry at M 24.5 needs no hundredths). */
export const formatMach = (mach: number): string => `M${NBSP}${formatNumber(mach, Math.abs(mach) < 10 ? 2 : 1)}`;
export const formatTwr = (twr: number): string => formatNumber(twr, 2);

/** Vessel mass, always in tonnes: one decimal below 1 000 t ("6.1 t", "28.5 t"), whole tonnes above. */
export function formatMass(kg: number): string {
  if (!Number.isFinite(kg)) return '—';
  return `${formatNumber(kg / 1000, Math.abs(kg) < 1e6 ? 1 : 0)}${NBSP}t`;
}

export function formatForce(n: number): string {
  if (!Number.isFinite(n)) return '—';
  if (Math.abs(n) < 1e6) return `${formatNumber(n / 1e3, 1)}${NBSP}kN`;
  return `${formatNumber(n / 1e6, 2)}${NBSP}MN`;
}

/** Warp factor "×1", "×1 000". */
/** Warp factor: "×4", "×100", and from a thousand in thousands, "×1k" ... "×100k" (fits the clock panel). */
export const formatWarp = (factor: number): string => (factor >= 1000 ? `×${formatNumber(factor / 1000, 0)}k` : `×${formatNumber(factor, 0)}`);

/**
 * A signed range with the sign spelled out: "12.3 km ahead" / "4.5 km behind" (positive = `pos`).
 * Below 0.5 m the target is "on track".
 */
export function formatSignedRange(m: number, pos: string, neg: string): string {
  if (!Number.isFinite(m)) return '—';
  if (Math.abs(m) < 0.5) return 'on track';
  return `${formatDistance(Math.abs(m))} ${m > 0 ? pos : neg}`;
}

/** Latitude / longitude "0.674° N  23.473° E". */
export function formatLatLon(latRad: number, lonRad: number): string {
  const lat = (latRad * 180) / Math.PI;
  let lon = (((lonRad * 180) / Math.PI + 540) % 360) - 180;
  if (lon === -180) lon = 180;
  return `${formatNumber(Math.abs(lat), 3)}°${NBSP}${lat >= 0 ? 'N' : 'S'}  ${formatNumber(Math.abs(lon), 3)}°${NBSP}${lon >= 0 ? 'E' : 'W'}`;
}
