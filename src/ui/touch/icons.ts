/** The icons on the glass, by the names the schemes use, in the 24 x 24 box of ../icons.ts. */
import { MARKER_ICONS, PORT_ALIGN_ICON, type IconDef } from '../icons';

const dot = (x: number, y: number, r: number): string => `M${x - r},${y}a${r},${r} 0 1,0 ${2 * r},0a${r},${r} 0 1,0 ${-2 * r},0`;
const ring = (x: number, y: number, r: number): string => dot(x, y, r);

const ICONS: Readonly<Record<string, IconDef>> = {
  use: { stroke: 'M8,12V5.6a1.6,1.6 0 0,1 3.2,0V11M11.2,10V4.4a1.6,1.6 0 0,1 3.2,0V11M14.4,11V6.4a1.6,1.6 0 0,1 3.2,0V14c0,4.2-2.6,7-6.2,7c-3,0-4.4-1.6-5.6-4L4,13.4c1-1.6,2.8-1,4,.8', width: 1.7 },
  stage: { stroke: 'M12,2.5c2.6,2.4 3.6,5 3.6,7.6H8.4c0-2.6 1-5.2 3.6-7.6ZM8.4,10.1V14H15.6V10.1M5,17.5H19M12,17.5V22M9,19.5L12,22.2L15,19.5', width: 1.8 },
  abort: { stroke: 'M12,3.2L21.2,19.4H2.8ZM12,9.2V13.6', fill: dot(12, 16.4, 1.2) },
  stick: { stroke: `${ring(12, 6.4, 3.4)}M12,9.8V17M4.5,20.5c0-4.6 15-4.6 15,0Z`, width: 1.9 },
  steady: MARKER_ICONS.stability,
  auto: { stroke: `M4,17.5c4.5,0 5-11 16-11M15.6,3.2L20.4,6.5L16.4,10.6`, fill: dot(4, 17.5, 2.2) },
  cut: { stroke: 'M5,19.5H19M12,4V15M7.5,10.8L12,15.3L16.5,10.8' },
  full: { stroke: 'M5,4.5H19M12,20V9M7.5,13.2L12,8.7L16.5,13.2' },
  stop: { stroke: 'M8.2,3.5H15.8L20.5,8.2V15.8L15.8,20.5H8.2L3.5,15.8V8.2ZM8.5,12H15.5' },
  slide: { stroke: 'M12,3V21M3,12H21M9.4,5.4L12,2.8L14.6,5.4M9.4,18.6L12,21.2L14.6,18.6M5.4,9.4L2.8,12L5.4,14.6M18.6,9.4L21.2,12L18.6,14.6', width: 1.8 },
  hold: MARKER_ICONS.prograde,
  rcs: { stroke: 'M9,9H15V15H9ZM12,6.5V3M12,17.5V21M6.5,12H3M17.5,12H21', width: 2 },
  fine: { stroke: `M3.5,8H20.5M3.5,16H20.5`, fill: `${dot(8, 8, 2.8)}${dot(13.5, 16, 2.8)}` },
  gear: { stroke: 'M7,4H17L18.5,9H5.5ZM6.5,9L3.5,18.5M17.5,9L20.5,18.5M1.8,19.5H6M18,19.5H22.2M12,9V14' },
  lamp: { stroke: `M12,3.5A6,6 0 0 0 8.5,14.4V17H15.5V14.4A6,6 0 0 0 12,3.5ZM9.5,20.5H14.5` },
  port: PORT_ALIGN_ICON,
  target: MARKER_ICONS.target,
  guide: { stroke: 'M5,3.5H19V20.5H5ZM8.5,8.5H15.5M8.5,12H15.5M8.5,15.5H12.5' },
  ball: { stroke: `${ring(12, 12, 8.8)}M3.2,12c3-2.4 14.6-2.4 17.6,0M9.5,12L12,14.2L14.5,12` },
  screen: { stroke: 'M3,4.5H21V17H3ZM8.5,20.5H15.5M7,13L10,9.5L13,12L17,8' },
  menu: { stroke: 'M4,6.5H20M4,12H20M4,17.5H20', width: 2.2 },
  more: { stroke: 'M5.5,9L12,15.5L18.5,9', width: 2.4 },
  map: { stroke: `M20.6,8.5c1.2,3.2-2,8-7,10.7s-10.2,2.4-11.4-.6`, fill: `${dot(11, 11, 4.4)}${dot(20.2, 7, 1.7)}`, width: 1.8 },
  eye: { stroke: `M2.5,12c4.6-7.4 14.4-7.4 19,0c-4.6,7.4-14.4,7.4-19,0Z`, fill: dot(12, 12, 3) },
  centre: { stroke: `${ring(12, 12, 4.4)}M12,2.5V6M12,18V21.5M2.5,12H6M18,12H21.5` },
  hud: { stroke: 'M3,8V4.5H7M17,4.5H21V8M21,16V19.5H17M7,19.5H3V16M8,12H16' },
  expand: { stroke: 'M14,10L20.5,3.5M14.8,3.5H20.5V9.2M10,14L3.5,20.5M9.2,20.5H3.5V14.8' },
  help: { stroke: 'M8.6,8.8a3.5,3.5 0 1,1 5.2,3.1c-1.3,.7-1.8,1.4-1.8,2.9', fill: dot(12, 18.6, 1.4), width: 2.3 },
  talk: { stroke: 'M4,4.5H20V16H11.5L7,20V16H4ZM8,8.5H16M8,12H13' },
  people: { stroke: `${ring(8.6, 8, 3.2)}M2.5,19.5c0-7.5 12.2-7.5 12.2,0M15,5.2a3.2,3.2 0 1,1 .8,5.9M17.3,13.8c2.6,.5 4.2,2.5 4.2,5.7` },
  yes: { stroke: 'M4.5,12.5L9.7,17.7L19.5,7', width: 2.6 },
  slower: { stroke: 'M11.5,5.5L5,12L11.5,18.5M19,5.5L12.5,12L19,18.5', width: 2.4 },
  faster: { stroke: 'M5,5.5L11.5,12L5,18.5M12.5,5.5L19,12L12.5,18.5', width: 2.4 },
  live: { stroke: `${ring(12, 12, 8.6)}M12,7V12L15.5,14.2` },
  helmet: { stroke: 'M4,15c-1.5-13.5 17.5-13.5 16,0c-2.5,5.5-13.5,5.5-16,0ZM8,8.8H16.5c1.2,0 1.5,5.2 0,5.2H8c-1.5,0-1.5-5.2 0-5.2Z', width: 1.8 },
  boots: { stroke: 'M8,3.5H14V13L20,16V19.5H8ZM8,16H14' },
  flaps: { stroke: 'M3,8.5H13c2,0 2,3 0,3H3ZM14.5,12.5L20.5,17.5' },
  hook: { stroke: 'M12,3V12a4.3,4.3 0 1,1-4.3,4.3M9.5,3H14.5' },
  engine: { stroke: 'M8.5,4H15.5V8.5L19,19H5L8.5,8.5ZM8.5,8.5H15.5' },
  fold: { stroke: 'M12,4V20M12,9L4,5.5V12L12,15.5M12,9L20,5.5V12L12,15.5' },
  park: { stroke: `${ring(12, 12, 9)}M10,17V7H13a3,3 0 0,1 0,6H10` },
  cruise: { stroke: 'M4.5,17.5a9,9 0 1,1 15,0M12,13L16.5,8.5' },
  focus: { stroke: `${ring(12, 12, 6)}`, fill: dot(12, 12, 2.2) },
  follow: { stroke: 'M4,12H16M11.5,7.5L16,12L11.5,16.5M20,5V19' },
  back: { stroke: 'M9.5,5L4,10.5L9.5,16M4,10.5H15c6.5,0 6.5,8.5 0,8.5H11' },
  anchor: { stroke: `${ring(12, 5.2, 2.4)}M12,7.6V20.5M8,10.8H16M4,13.2c.6,9.6 15.4,9.6 16,0M2.6,15.4L4,13L6.4,14.4M21.4,15.4L20,13L17.6,14.4`, width: 1.8 },
  berth: { stroke: 'M3,18V7M3,14H21V18M21,14V12.5c0-1.5-1-2.5-2.5-2.5H9V14M6,10.5H6.1' },
};

/** The icon of a name; the plain dots of "more" for one nobody has drawn. */
export const controlIcon = (name: string): IconDef => ICONS[name] ?? { stroke: '', fill: `${dot(5.5, 12, 1.9)}${dot(12, 12, 1.9)}${dot(18.5, 12, 1.9)}` };
export const hasControlIcon = (name: string): boolean => name in ICONS;
