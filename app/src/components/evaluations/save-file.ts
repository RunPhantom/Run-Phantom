/** Hands a text to the browser as a download. The page never writes into a repository itself. */
export function saveFile(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" })), anchor = document.createElement("a");
  anchor.href = url; anchor.download = name; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
/** The command looks for the baseline under the name of the dataset file, so the page says which name that is. */
export function saveBaselineFile({ fileName, text }: { fileName: string; text: string }): string {
  saveFile(fileName, text);
  return `Saved ${fileName}. Commit it beside ${fileName.replace(/\.baseline\.json$/, ".json")} and add --baseline file to your command.`;
}
