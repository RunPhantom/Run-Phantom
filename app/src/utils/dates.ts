/** Dates and times in the language of the browser. `toLocaleString` also accepts a broken time from a trace, where `Intl` throws. */
const format = (options: Intl.DateTimeFormatOptions) => (time: number, timeZone?: string) => new Date(time).toLocaleString(undefined, timeZone ? { ...options, timeZone } : options);

const DAY = { day: "numeric", month: "short" } as const, CLOCK = { hour: "numeric", minute: "2-digit" } as const;
export const day = format(DAY);
export const weekday = format({ weekday: "short" });
export const weekdayAndDay = format({ weekday: "short", ...DAY });
export const clock = format(CLOCK);
export const clockWithSeconds = format({ ...CLOCK, second: "2-digit" });
export const moment = format({ ...DAY, ...CLOCK });
/** With the year and the seconds, for a tooltip or a record. */
export const fullTime = format({ year: "numeric", ...DAY, ...CLOCK, second: "2-digit" });
