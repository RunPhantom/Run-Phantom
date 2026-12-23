import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";

/**
 * Notices the end of a process by itself. The process keeps a connection open, and the system closes it when the process ends, however
 * that happens. A process number does not show this: Windows gives the number of an ended process to the next one within moments.
 */
export async function openLifelines() {
  const open = new Map<string, Socket>(), waiting = new Set<() => void>();
  let seen = 0;
  const changed = () => { for (const look of [...waiting]) look(); };
  const server = createServer(socket => {
    let name = "";
    socket.on("error", () => { /* A killed process resets the connection. */ });
    socket.on("data", chunk => { if (name) return; name = `${chunk.toString()}#${seen++}`; open.set(name, socket); changed(); });
    socket.on("close", () => { open.delete(name); changed(); });
  });
  server.listen(0, "127.0.0.1"); server.unref();
  await once(server, "listening");
  const until = (ready: () => boolean, what: string, ms = 30_000) => new Promise<void>((resolve, reject) => {
    const look = () => { if (ready()) { clearTimeout(limit); waiting.delete(look); resolve(); } }, limit = setTimeout(() => { waiting.delete(look); reject(new Error(`${what}. Still running: ${[...open.keys()].join(", ") || "nothing"}`)); }, ms);
    waiting.add(look); look();
  });
  return {
    port: (server.address() as AddressInfo).port,
    /** Processes that ever reported, and those that have not ended. */
    get seen() { return seen; }, get running() { return open.size; },
    started: (count: number) => until(() => seen >= count, `${count} processes did not start`),
    allEnded: () => until(() => open.size === 0, "A process was left running"),
    close: () => { for (const socket of open.values()) socket.destroy(); server.close(); },
  };
}
/** Source text for a script. It goes on once the connection stands, and the connection does not keep the process alive. */
export const holdLifeline = (port: number | string, name: string) => `const lifeline = (await import("node:net")).connect(Number(${JSON.stringify(String(port))}), "127.0.0.1"); lifeline.on("error", () => {}); await new Promise(done => lifeline.write(${JSON.stringify(name)}, done)); lifeline.unref();`;
