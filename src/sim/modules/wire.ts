/** An arresting wire: numbers for the hook that takes it. */
import type { KindOf } from './kind';

export const wire: KindOf<'wire'> = {
  type: 'wire',
  create: () => ({ type: 'wire' }),
  fields: () => [],
};
