import type { AssistLaw } from '@/core/contracts/control';

/** A law that adds nothing of its own: what is asked is what the modules get. */
export function direct(id: string, setPoints: readonly string[]): AssistLaw {
  return {
    id,
    setPoints,
    memory: [],
    needs: [],
    step: (state, _view, applied) => {
      const asked = state.controls.values;
      for (let i = 0; i < asked.length; i++) applied[i] = asked[i]!;
    },
  };
}
