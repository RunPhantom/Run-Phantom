/** The day on the clock of this machine, as the pages show it. In UTC it would often be the day before or after. */
export function localDate(time: number | string): string {
  const date = new Date(time), two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}
