/**
 * pi-mux message — format: incoming content construction + reply note.
 * Extracted 1:1 from the former monolithic src/message.ts (Phase 1).
 */

/**
 * Note to the model appended to the incoming content: without it models
 * simply reply with text — and text is invisible in mux.
 * The TUI renderer hides it again (stripMuxReplyNote).
 */
export const MUX_REPLY_NOTE = "Nobody reads your plain-text output. Use the message tool to respond. (Messages may be duplicated on redelivery — treat as at-least-once; if unsure, ask.)";

/** Build incoming content: sender prefix + text + (Context-Block) + reply note. */
export function muxMessageContent(msg: { from: string; text: string }, contextBlock = ""): string {
  return `[Message from ${msg.from}]\n\n${msg.text}`
    + (contextBlock ? `\n\n${contextBlock}` : "")
    + `\n\n(${MUX_REPLY_NOTE})`;
}

/** Remove the reply note from the content (for the TUI rendering). */
export function stripMuxReplyNote(content: string): string {
  // Greedy bis zur LASTEN Klammer: der Hinweis darf verschachtelte Klammern
  // enthalten (z.B. „…(at-least-once…)").
  return content.replace(/\n\n\(Nobody reads your plain-text output.*\)\s*$/, "");
}
