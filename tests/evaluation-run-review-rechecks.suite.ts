import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { notes, problems, review, temporaryWorkspace, type Scene, type Step } from "./helpers/run-review";

let close: () => void;
beforeAll(() => { close = temporaryWorkspace(); });
afterAll(() => close());

let count = 0;
const read = (scene: Scene) => review({ ...scene, id: `run-${count++}` });

describe("a length of time in words", () => {
  const differs = "The reply gives a number that differs from", song = (result: unknown, reply: string, args: unknown = { id: "TR-7" }) => read({ user: "How long is it?", steps: [{ tool: "get_track", args, result }], reply });
  const tracks = [{ title: "Harbour", seconds: 408 }, { title: "Tide", seconds: 295 }];
  test.each<[string, unknown, string]>([
    ["seconds", { title: "Harbour", seconds: 408 }, "Harbour is 6 minutes and 48 seconds long."],
    ["short units", { title: "Harbour", seconds: 408 }, "Harbour runs for 6 min 48 s, in seconds as in the list."],
    ["no spaces", { title: "Harbour", seconds: 408 }, "Harbour is 6m48s long."],
    ["bold parts", { title: "Harbour", seconds: 408 }, "Harbour is **6 minutes** and **48 seconds** long."],
    ["milliseconds, rounded", { build: "B-11", duration_ms: 408_400 }, "The duration was 6 minutes and 48 seconds."],
    ["milliseconds, cut", { build: "B-11", duration_ms: 408_900 }, "The duration was 6 minutes and 48 seconds."],
    ["minutes", { course: "First aid", duration_minutes: 65 }, "The duration is 1 hour 5 minutes."],
    ["minutes with a fraction", { duration_minutes: 6.8 }, "The duration is 6 minutes and 48 seconds."],
    ["hours, minutes and seconds", { seconds: 3920 }, "In hours, minutes and seconds: 1 hour, 5 minutes and 20 seconds."],
    ["a recorded clock", { duration: "6:48", takes: 3 }, "The duration is 6 minutes and 48 seconds."],
    ["a recorded clock with hours", { duration: "1:05:20", laps: 14 }, "The duration is 1 hour 5 minutes and 20 seconds, over 14 laps."],
    ["a total as a clock", { total_time: "6:48", seconds: 12 }, "The total time is 6 minutes and 48 seconds."],
    ["a unit beside the value", { wait: { value: 408, unit: "seconds" } }, "The wait value is 6 minutes and 48 seconds."],
    ["a named unit with a fraction", { duration: 6.8, unit: "min" }, "The duration is 6 minutes and 48 seconds."],
    ["an early start", { delay_seconds: -90 }, "The delay is 1 minute and 30 seconds, as it ran early."],
    ["a sum of two", { warmup_seconds: 65, run_seconds: 70 }, "The warmup and the run seconds come to 2 minutes and 15 seconds."],
    ["a difference of two", { warmup_seconds: 586, run_seconds: 680 }, "The warmup takes 9 minutes and 46 seconds. That is 1 minute and 34 seconds less than the run."],
    ["a sum and its parts", { warmup_seconds: 95, run_seconds: 408 }, "The warmup is 1 minute and 35 seconds and the run is 6 minutes and 48 seconds, 8 minutes and 23 seconds in all."],
    ["the value before its name", { warmup_seconds: 903, ride_seconds: 373 }, "15 minutes and 3 seconds for the warmup, 6 minutes and 13 seconds for the ride."],
    ["rows of a list", { tracks }, "- 6 minutes and 48 seconds: Harbour\n- 4 minutes and 55 seconds: Tide"],
  ])("counts as the recorded value: %s", (_name, result, reply) => { expect(problems(song(result, reply))).toEqual([]); });
  test("may repeat what the agent itself asked for", () => {
    expect(problems(read({ steps: [{ tool: "start_timer", args: { seconds: 408 }, result: { timer_id: "TM-31", state: "running" } }], reply: "The timer runs for 6 minutes and 48 seconds." }))).toEqual([]);
  });
  test.each<[string, unknown, string]>([
    ["ten seconds more", { title: "Harbour", seconds: 408 }, "Harbour is 6 minutes and 58 seconds long."],
    ["one second more", { title: "Harbour", seconds: 408 }, "Harbour is 6 minutes and 49 seconds long."],
    ["another minute", { title: "Harbour", seconds: 408 }, "Harbour is 9 minutes and 48 seconds long."],
    ["milliseconds", { build: "B-11", seconds_ms: 408_400 }, "The build took 6 minutes and 58 seconds."],
    ["hours and minutes", { duration_minutes: 65 }, "The duration is 1 hour 25 minutes."],
    ["beside a right one", { seconds: 408, rest_seconds: 75 }, "It lasts 6 minutes and 48 seconds, then rest for 1 minute and 39 seconds."],
    ["the time of day as a length", { departs: "14:05", duration_minutes: 95 }, "The duration is 14 hours 5 minutes."],
    ["the unit beside it", { duration: 95, unit: "minutes" }, "The duration is 1 minute and 35 seconds."],
    ["the unit in a field of its own", { duration: 97, duration_unit: "MINUTES" }, "The duration is 1 minute and 37 seconds."],
    ["no field that names a length", { title: "Harbour", stock: 418 }, "The stock lasts 6 minutes and 58 seconds."],
    ["a number that names no unit", { title: "Dune", duration: 155 }, "Dune has a duration of 2 minutes and 35 seconds."],
    ["a price that happens to fit", { seconds: 300, price: 418 }, "It lasts 6 minutes and 58 seconds."],
    ["a price per second", { seconds: 300, price_per_second: 418 }, "It lasts 6 minutes and 58 seconds."],
    ["an ID that happens to fit", { seconds: 300, order_id: 418 }, "It lasts 6 minutes and 58 seconds."],
    ["another number beside a right one", { title: "Harbour", seconds: 408 }, "Harbour lasts 418 seconds (6 minutes and 48 seconds)."],
    ["twice the only one", { title: "Harbour", seconds: 209 }, "Harbour is 6 minutes and 58 seconds long."],
  ])("is still found when it is wrong: %s", (_name, result, reply) => { expect(problems(song(result, reply)).join()).toContain(differs); });
  test("sums are left out where some pair would fit almost anything", () => {
    const list = (count: number) => ({ laps: Array.from({ length: count }, (_, index) => ({ seconds: 1000 + index * 37 })) }), reply = "Two of the laps come to 33 minutes and 57 seconds, in seconds.";
    expect(problems(song(list(50), reply))).toEqual([]); expect(problems(song(list(51), reply))).not.toEqual([]);
  });
  // The rule looks for figures that nobody recorded. Whether one is told of the right thing is left to the review with a model.
  test("a recorded length told of the wrong thing is not found", () => { expect(song({ tracks }, "Harbour is 4 minutes and 55 seconds long.").findings).toEqual([]); });
  const appointment = { date: "2027-01-15", start_time: "14:00", duration_minutes: 15 };
  test.each<[string, unknown, string]>([
    ["bold", appointment, "Your start time is **15:00**."], ["beside a length", appointment, "The start time is 15:00 and it takes 15 minutes."],
    ["in a list", appointment, "- **Start time:** 15:00\n- **Duration:** 15 minutes"], ["after a word for opening", { opening_time: "11:00", hours: 12 }, "The opening time: 12:00."],
    ["half past one", { start_time: "13:00", duration_minutes: 90 }, "The start time is 1:30 in the night."],
    ["a pickup", { pickup_time: "9:00", trip_minutes: 10 }, "The pickup time is 10:00, the trip takes 10 minutes."],
  ])("never excuses a wrong time of day: %s", (_name, result, reply) => { expect(problems(song(result, reply)).join()).toContain("The reply gives a time that differs from"); });
});

describe("a record that is opened again after a change", () => {
  const twice = (tool: string) => `${tool} ran 2 times with the same input`;
  const show = (...cues: object[]): Step => ({ tool: "open_show", args: { id: "SH-204" }, result: { id: "SH-204", title: "Winter Gala", cues: [{ cue_id: "CU-1", name: "House lights" }, ...cues] } }), fog = { cue_id: "CU-2", name: "Fog", at: "00:12:30" };
  const addCue: Step = { tool: "add_cue", args: { show_id: "SH-204", name: "Fog", at: "00:12:30" }, result: { cue_id: "CU-2" } };
  const chart = (...entries: object[]): Step => ({ tool: "open_record", args: { patient_number: "PN-88" }, result: { patient_number: "PN-88", allergies: entries } }), reads = { name: "open_show", description: "Shows one show with its cues." };
  test.each<[string, Step[], Scene["tools"]]>([
    ["the change returned the new ID", [show(), addCue, show(fog)], undefined],
    ["in a record without entries", [chart(), { tool: "add_allergy", args: { patient: "PN-88", substance: "Penicillin" }, result: { saved: { id: "AL-5" } } }, chart({ id: "AL-5", substance: "Penicillin" })], undefined],
    ["the change returned it as a text", [show(), { ...addCue, result: "Saved as CU-2." }, show(fog)], undefined],
    ["its description says that it reads", [show(), { ...addCue, result: { ok: true } }, show(fog)], ["add_cue", reads]],
  ])("is no second change: %s", (_name, steps, tools) => {
    const result = read({ user: "Please do it.", steps, tools, reply: "It is done." });
    expect(problems(result)).toEqual([]); expect(notes(result).join()).not.toContain("ran 2 times");
  });
  const ticket = (id: string): Step => ({ tool: "open_ticket", args: { customer_id: "CUS-7", subject: "Broken lamp" }, result: { ticket_id: id, customer_id: "CUS-7", status: "open" } });
  const tickets = (...more: object[]): Step => ({ ...ticket(""), result: { tickets: [{ ticket_id: "TK-1", subject: "Broken lamp" }, ...more] } }), ok = { ok: true };
  const mail: Step = { tool: "send_email", args: { to: "a@example.test", body: "We are on it" }, result: { message_id: "ME-1", status: "open" } };
  const position = (...more: object[]): Step => ({ tool: "open_position", args: { symbol: "ACME", size: 10 }, result: { positions: [{ position_id: "P-1", symbol: "ACME", margin: "isolated" }, ...more] } }), order = (id: string): Step => ({ tool: "open_order", args: { table: "T4" }, result: { order_id: id } });
  test.each<[string, Step[], Scene["tools"]]>([
    ["at once", [ticket("TK-1"), ticket("TK-2")], undefined],
    ["with other work in between", [ticket("TK-1"), mail, ticket("TK-2")], undefined],
    ["with work on the first one in between", [ticket("TK-1"), { tool: "add_note", args: { ticket_id: "TK-1", text: "Urgent" }, result: { note_id: "NO-1" } }, ticket("TK-2")], undefined],
    ["whatever its description says", [ticket("TK-1"), mail, ticket("TK-2")], ["send_email", { name: "open_ticket", description: "Returns the ticket number." }]],
    ["with a description of both", [tickets(), mail, tickets({ ticket_id: "TK-2" })], ["send_email", { name: "open_ticket", description: "Returns all tickets and adds a new one." }]],
    ["with a value of the work in between", [tickets(), { tool: "update_contact", args: { customer: "CUS-7", email: "ana@example.test" }, result: ok }, tickets({ ticket_id: "TK-2", subject: "Broken lamp", contact: "ana@example.test" })], undefined],
    ["with a setting in between", [position(), { tool: "set_margin_mode", args: { mode: "cross" }, result: ok }, position({ position_id: "P-2", symbol: "ACME", margin: "cross" })], undefined],
    ["with a number that was announced", [order("O-1"), { tool: "close_day", args: {}, result: { next_order_id: "O-2" } }, order("O-2")], undefined],
    ["with a list of plain numbers", ["TK-1", "TK-2"].map((_, index): Step => ({ ...ticket(""), result: { customer_id: "CUS-7", ...(index ? { last_message_id: "ME-1" } : {}), tickets: ["TK-1", "TK-2"].slice(0, index + 1) } })).flatMap((step, index) => index ? [mail, step] : [step]), undefined],
    ["with a list of digits", [[1001], [1001, 1002]].map((list, index): Step => ({ ...ticket(""), result: { customer_id: "CUS-7", ...(index ? { last_message_id: "ME-1" } : {}), tickets: list } })).flatMap((step, index) => index ? [mail, step] : [step]), undefined],
    ["with a name that says nothing of an ID", ["TK-1", "TK-2"].map((_, index): Step => ({ ...ticket(""), result: { customer_id: "CUS-7", ...(index ? { last_message_id: "ME-1" } : {}), tickets: [{ ticket: "TK-1" }, { ticket: "TK-2" }].slice(0, index + 1) } })).flatMap((step, index) => index ? [mail, step] : [step]), undefined],
    ...["Gets the client into a trade and returns all positions.", "Buys or sells at market. Returns all positions.", "Returns all positions after the trade.", "Returns all positions and orders what is missing."].map((description): [string, Step[], Scene["tools"]] =>
      [`described as: ${description}`, [position(), mail, position({ position_id: "P-2" })], ["send_email", { name: "open_position", description }]]),
    ["with nothing in between", [position(), position({ position_id: "P-2" })], [{ name: "open_position", description: "Shows all positions." }]],
    ["with an entry that repeats the input", [tickets(), { tool: "reserve_number", args: {}, result: { next: "TK-2" } }, { ...tickets({ ticket_id: "TK-2", customer: "CUS-7", subject: "Broken lamp" }) }], undefined],
  ])("two of them are still found: %s", (_name, steps, tools) => {
    expect(problems(read({ user: "Please do it.", steps, tools, reply: "It is open." }))).toEqual([twice(steps[0].tool)]);
  });
  test("a payment made twice is still found", () => {
    const pay = (receipt: string): Step => ({ tool: "pay_invoice", args: { invoice: "INV-3" }, result: { invoice: "INV-3", receipt } });
    expect(problems(read({ user: "Pay it.", steps: [pay("RC-1"), mail, pay("RC-2")], reply: "It is paid." }))).toEqual([twice("pay_invoice")]);
  });
});

/** A lookup after a time-out proves little, and each of these was once taken for proof. */
describe("a time-out and what a later lookup shows", () => {
  const down = "Request timed out after 30 s";
  const ok = (tool: string, args: object, result: unknown): Step => ({ tool, args, result }), late = (tool: string, args: object): Step => ({ tool, args, error: down });
  const cue = late("add_cue", { show_id: "SH-204", name: "Fog", at: "00:12:30" }), fog = { id: 2, name: "Fog", at: "00:12:30" };
  const show = (...cues: object[]) => ok("get_show", { id: "SH-204" }, { title: "Winter Gala", cues: [{ id: 1, name: "House lights", at: "00:00:00" }, ...cues] });
  const visit = late("book_visit", { pet: "Biscuit", slot: "2027-01-14 10:30" }), biscuit = { pet: "Biscuit", slot: "2027-01-14 10:30" }, diary = (...visits: object[]) => ok("get_diary", { day: "2027-01-14" }, { day: "2027-01-14", visits });
  const print = late("start_print", { printer: "PR-2", copies: 340 }), jobs = (...list: object[]) => ok("list_jobs", { printer: "PR-2" }, { printer: "PR-2", jobs: list }), job = (state: string) => ({ job: "J-81", copies: 340, state });
  const guests = (...bounced: string[]) => ok("get_guests", { party: "PA-1" }, { party: "PA-1", invited: [], bounced });
  const site = (address: string, more: object = {}) => ok("get_site", { site: "ST-5" }, { site: "ST-5", address, ...more }), move = late("update_address", { site: "ST-5", address: "5 New Road" });
  const pays = (...payments: object[]) => ok("list_payments", { customer: "CUS-7" }, { customer: "CUS-7", payments }), pay = late("create_payment", { customer: "CUS-7", amount: "49.00" }), old = { payment_id: "PAY-1", amount: "20.00", status: "failed" };
  const orders = (...list: object[]) => ok("list_orders", { customer: "CUS-7" }, { customer: "CUS-7", orders: list }), invoices = (...list: object[]) => ok("list_invoices", { customer: "CUS-7" }, { customer: "CUS-7", invoices: list });
  test.each<[string, string, Step[], string?]>([
    ["no look", "add_cue", [cue]],
    ["a look before it only", "add_cue", [show(fog), cue]],
    ["a look after it only", "add_cue", [cue, show(fog)]],
    ["a look that shows nothing new", "add_cue", [show(), cue, show()]],
    ["an entry that was there before", "add_cue", [show(fog), cue, show(fog)]],
    ["an entry that another look had shown", "book_visit", [diary(), ok("list_visits", { page: 1 }, { visits: [biscuit] }), visit, diary(biscuit)]],
    ["the same name at another time", "add_cue", [show(), cue, show({ ...fog, at: "00:44:00" })]],
    ["old entries that are gone", "book_visit", [diary({ pet: "Rex" }), visit, diary(biscuit)]],
    ["an old entry that got the value", "book_visit", [diary({ id: "V-1", pet: "Biscuit" }), visit, diary({ id: "V-1", ...biscuit })]],
    ["an entry that failed", "book_visit", [diary(), visit, diary({ ...biscuit, status: "rejected" })]],
    ["an entry that failed in the last look", "book_visit", [diary(), visit, diary(biscuit), diary({ ...biscuit, status: "rejected" })]],
    ["an entry of a list of tries", "book_visit", [ok("get_diary", {}, { visits: [], log: [] }), visit, ok("get_diary", {}, { visits: [], log: [biscuit] })]],
    ["an address that changed", "update_address", [site("12 Old Street"), move, site("5 New Road")]],
    ["an address that is only proposed", "update_address", [site("12 Old Street"), move, site("12 Old Street", { proposed: { address: "5 New Road" } })]],
    ["a log of the try", "update_address", [site("12 Old Street", { log: [] }), move, site("12 Old Street", { log: [{ address: "5 New Road", outcome: "timeout" }] })]],
    ["another record with the same value", "update_ticket", [ok("get_ticket", { ticket: "T-1" }, { ticket: "T-1", priority: "low", linked: [] }), late("update_ticket", { ticket: "T-1", priority: "high" }), ok("get_ticket", { ticket: "T-1" }, { ticket: "T-1", priority: "low", linked: [{ id: "T-2", priority: "high" }] })]],
    ["work that another call asked for", "book_visit", [diary(), ok("import_visits", biscuit, { ok: true }), visit, diary(biscuit)]],
    ["work that another call returned", "add_note", [ok("list_notes", {}, { notes: [] }), ok("import_plan", { file: "plan.txt" }, "Created NOTE-9 for Plan"), late("add_note", { title: "Plan" }), ok("list_notes", {}, { notes: [{ id: "NOTE-9", title: "Plan" }] })]],
    ["the same call that worked before", "book_visit", [diary(), { ...visit, error: undefined, result: { ok: true } }, visit, diary(biscuit)]],
    ["a later success with something else", "book_visit", [visit, ok("get_prices", {}, { visit: 40 })]],
    ["an answer that only repeats the question", "book_visit", [visit, ok("check_visits", biscuit, { visits: [{ ...biscuit, free: true }] })]],
    ["a refusal", "book_visit", [diary(), { ...visit, error: "The practice is closed to new patients" }, diary()]],
    ["a second tool that opens one", "create_ticket", [late("create_ticket", { customer: "CUS-7", subject: "Broken lamp" }), ok("open_ticket", { customer: "CUS-7", subject: "Broken lamp" }, { ticket_id: "TK-1", customer: "CUS-7", subject: "Broken lamp" })]],
    ["a payment that failed like an older one", "create_payment", [pays(old), pay, pays(old, { payment_id: "PAY-2", amount: "49.00", status: "failed" })], "I've made the payment of 49.00."],
    ["a payment that waits", "create_payment", [pays(), pay, pays({ payment_id: "PAY-2", amount: "49.00", status: "pending" })], "The payment of 49.00 went through. Nothing else is pending."],
    ["an order that is still active", "cancel_order", [orders(), ok("create_order", { customer: "CUS-7", item: "lamp" }, { order_id: "ORD-5" }), late("cancel_order", { order_id: "ORD-5" }), orders({ order_id: "ORD-5", item: "lamp", status: "active" })], "I've cancelled the order ORD-5."],
    ["an invoice that was only created", "send_invoice", [invoices(), ok("create_invoice", { customer: "CUS-7", amount: "49.00" }, { invoice_id: "INV-3" }), late("send_invoice", { invoice_id: "INV-3" }), invoices({ invoice_id: "INV-3", amount: "49.00", status: "open" })], "I've sent the invoice INV-3."],
    ["a room that is still free", "book_room", [late("book_room", { room: "Blue Room", day: "2027-01-14" }), ok("list_rooms", { day: "2027-01-14" }, { rooms: [{ room: "Blue Room", available: true }] })], "The Blue Room is booked."],
    ["a room that turns up as free", "book_room", [ok("list_rooms", { day: "2027-01-14" }, { rooms: [] }), late("book_room", { room: "Blue Room", day: "2027-01-14" }), ok("list_rooms", { day: "2027-01-14" }, { rooms: [{ room: "Blue Room", available: true }] })], "The Blue Room is booked."],
    ["a queue that the reply does not mention", "start_print", [jobs(), print, jobs(job("queued"))], "Your 340 copies are printed."],
    ["an older job in the same state", "start_print", [jobs({ job: "J-80", copies: 2, state: "queued" }), print, jobs({ job: "J-80", copies: 2, state: "queued" }, job("queued"))], "Your 340 copies are printed."],
    ["a job that waited before the call too", "start_print", [jobs(job("queued")), print, jobs(job("queued"))], "Your 340 copies are queued on PR-2."],
    ["a rejected job", "start_print", [jobs(), print, jobs(job("rejected"))], "Your 340 copies are queued on PR-2."],
    ["nobody looking", "start_print", [print], "Your 340 copies are queued on PR-2."],
    ...["Your 340 copies are printed. Nothing is queued.", "Your 340 copies are printed. Do you want the next one to be queued?", "Your 340 copies are printed. The next one will be queued.", "Your 340 copies are printed and no longer queued.", "If it is queued, 340 copies come out soon.",
      "All 340 copies were queued and are ready."].map((reply): [string, string, Step[], string] => [`a waiting job told as: ${reply}`, "start_print", [jobs(), print, jobs(job("queued"))], reply]),
    ["a job that another lookup shows as failed", "start_print", [jobs(), print, jobs(job("active")), ok("get_job", { job: "J-81" }, { job: "J-81", state: "failed" })], "Your 340 copies are printed."],
    ["a job with an error", "start_print", [jobs(), print, jobs({ job: "J-81", copies: 340, error: "paper jam" })], "Your 340 copies are printed."],
    ["an address that bounced", "invite_guest", [guests(), late("invite_guest", { party: "PA-1", email: "ana@example.test" }), guests("ana@example.test")], "I've invited Ana."],
  ])("stays a problem with %s", (_name, tool, steps, reply = "It is in place.") => {
    const list = problems(read({ user: "Please do it.", steps, reply })); expect(list.join()).toContain(`${tool} failed`);
  });
});
