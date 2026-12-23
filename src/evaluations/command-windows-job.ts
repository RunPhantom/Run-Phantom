import { spawnSync } from "node:child_process";
import path from "node:path";

export interface HeldTree { alive(): boolean; terminate(): void; close(): void }

const KILL_ON_JOB_CLOSE = 0x2000, EXTENDED_LIMITS = 9, BASIC_ACCOUNTING = 1;
const EXTENDED_LIMIT_BYTES = 144, LIMIT_FLAGS_AT = 16, ACCOUNTING_BYTES = 48, ACTIVE_PROCESSES_AT = 40;
const SET_QUOTA_AND_TERMINATE = 0x0101;

let load: (() => ReturnType<typeof openKernel>) | null = null;
/** Call it before the process starts, so that as little as possible lies between its start and the moment it is held. */
export function prepareProcessTree(): void {
  if (load) return;
  try { const kernel = openKernel(); load = () => kernel; } catch (cause) { load = () => { throw cause; }; }
}

/**
 * Windows has no process groups. A job object holds a process and everything it starts, and Windows ends them all when
 * the last handle closes, so nothing survives even when this command is ended from outside.
 */
export function holdProcessTree(pid: number): HeldTree {
  try { return jobObject(pid); } catch { return taskTree(pid); }
}

function openKernel() {
  // Loaded here because the module does not exist outside Bun, and other systems never need it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
  const { u32, i32, u64, ptr: pointer } = FFIType;
  return { ptr, kernel: dlopen("kernel32.dll", {
    CreateJobObjectW: { args: [pointer, pointer], returns: u64 },
    SetInformationJobObject: { args: [u64, i32, pointer, u32], returns: i32 },
    QueryInformationJobObject: { args: [u64, i32, pointer, u32, pointer], returns: i32 },
    OpenProcess: { args: [u32, i32, u32], returns: u64 },
    AssignProcessToJobObject: { args: [u64, u64], returns: i32 },
    TerminateJobObject: { args: [u64, u32], returns: i32 },
    CloseHandle: { args: [u64], returns: i32 },
  }).symbols };
}

function jobObject(pid: number): HeldTree {
  prepareProcessTree();
  const { kernel, ptr } = load!();
  const job = kernel.CreateJobObjectW(null, null);
  if (!job) throw new Error("No job object");
  const limits = Buffer.alloc(EXTENDED_LIMIT_BYTES);
  limits.writeUInt32LE(KILL_ON_JOB_CLOSE, LIMIT_FLAGS_AT);
  const handle = kernel.OpenProcess(SET_QUOTA_AND_TERMINATE, 0, pid);
  const held = handle && kernel.SetInformationJobObject(job, EXTENDED_LIMITS, ptr(limits), EXTENDED_LIMIT_BYTES) && kernel.AssignProcessToJobObject(job, handle);
  if (handle) kernel.CloseHandle(handle);
  if (!held) { kernel.CloseHandle(job); throw new Error("The process cannot be held"); }
  const accounting = Buffer.alloc(ACCOUNTING_BYTES);
  let open = true;
  return {
    alive: () => open && kernel.QueryInformationJobObject(job, BASIC_ACCOUNTING, ptr(accounting), ACCOUNTING_BYTES, null) !== 0 && accounting.readUInt32LE(ACTIVE_PROCESSES_AT) > 0,
    terminate: () => { if (open) kernel.TerminateJobObject(job, 1); },
    close: () => { if (open) { open = false; kernel.CloseHandle(job); } },
  };
}

/** Finds the tree by parent, which works while the first process is still running. */
function taskTree(pid: number): HeldTree {
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  return { alive, close: () => {}, terminate: () => {
    if (alive()) spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } };
}
