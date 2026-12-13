import { defineState } from '@minimax/mcode-plugin-extension';

/**
 * The plugin's state.
 *
 * The host keeps it and hands it back to every drawing, so the pane draws
 * from state alone and never asks for data while drawing.
 *
 * The complex fields are typed loosely on purpose: they carry whatever the
 * MCP server answered, and the host's `Json` contract does not model optional
 * properties.
 */
export const state = defineState({
  /** Which realm the pane shows: the domestic one or the international one. */
  providerId: { default: 'workbuddy' },
  /** The account summary: signed in, balance, packages, check-in state. */
  status: { default: null as any },
  /** The model list, with the switches and the detection results. */
  models: { default: [] as any[] },
  /** The check-in log of the current realm. */
  log: { default: [] as any[] },
  /** The model search text. */
  filter: { default: '' },
  /** A short line about the last action. */
  message: { default: '' },
  /** What is in flight, so the pane can say so instead of looking stuck. */
  busy: { default: '' },
  /** The browser sign-in in flight: the URL to open and the state to poll. */
  signin: { default: null as any },
  /** The pasted credential document. */
  paste: { default: '' },
});

// Gives `ctx.state` literal keys and value types in the editor.
declare module '@minimax/mcode-plugin-extension' {
  interface ExtensionStateRegistry {
    readonly spec: typeof state.spec;
  }
}
