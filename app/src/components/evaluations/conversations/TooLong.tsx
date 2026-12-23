/** A field that cut a pasted text would drop its end without a word. */
export function TooLong({ text, max }: { text: string; max: number }) {
  return text.length <= max ? null : <p role="status" className="conversation-problem">{text.length.toLocaleString("en-US")} characters. The most is {max.toLocaleString("en-US")}.</p>;
}
