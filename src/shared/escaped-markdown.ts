/**
 * Markdown that reached the Board escaped twice (card #689, D150). Now and then the agent writes the
 * JSON string escapes of a tool argument as text, and a card description arrives as one line with a
 * literal backslash-n where each line break should be, and a backslash before each quote. The card
 * then shows one paragraph with the escapes in it, and a description that opens with "## " becomes a
 * single heading in bold. Measured in the Board on 22/12/2026: 8 descriptions of 689, all written
 * by the Slack triage automation through card_create; in the same run a fifth card came out right.
 *
 * Only text with no real line break and a literal line break that starts a Markdown block (a blank
 * line, a list item, a heading, a quote) is undone. A one-line comment with a Windows path
 * (C:\nvm4w\nodejs) or a mention of the escape itself stays as written.
 */

/** Literal "\n" followed by another "\n" or by the start of a Markdown block. */
const ESCAPED_BLOCK_BREAK = /\\n(?:\\n|[-*+] |#{1,6} |> |\d+[.)] )/;

/** One escape of a JSON string, read left to right so an escaped backslash is consumed whole. */
const JSON_ESCAPE = /\\(?:u([0-9a-fA-F]{4})|([\\"nrt]))/g;

export function isDoublyEscaped(text: string): boolean {
  return !/[\r\n]/.test(text) && ESCAPED_BLOCK_BREAK.test(text);
}

/** The text with one level of JSON string escapes undone, when it looks escaped twice; else as is. */
export function undoDoubleEscape(text: string): string;
export function undoDoubleEscape(text: string | undefined): string | undefined;
export function undoDoubleEscape(text: string | undefined): string | undefined {
  if (text === undefined || !isDoublyEscaped(text)) return text;
  return text.replace(JSON_ESCAPE, (_match, hex: string | undefined, ch: string | undefined) => {
    if (hex) return String.fromCharCode(parseInt(hex, 16));
    switch (ch) {
      case 'n':
        return '\n';
      case 'r':
        return '';
      case 't':
        return '\t';
      default:
        return ch as string;
    }
  });
}
