import type { Tty } from "../core/add/picker";

// The terminal, key by key. Undefined when there is nobody to ask (a pipe, CI): the caller then changes nothing.
// `curl | sh` occupies stdin, so install.sh hands the binary /dev/tty as stdin.
export function openTty(input = process.stdin, output = process.stdout): Tty | undefined {
  if (!input.isTTY || !output.isTTY) return undefined;
  const queue: string[] = [];
  let wake: ((v: string | undefined) => void) | undefined;
  let ended = false;
  const push = (v: string | undefined) => {
    if (wake) wake(v);
    else if (v !== undefined) queue.push(v);
    wake = undefined;
  };
  const onData = (d: Buffer) => push(d.toString("utf8"));
  const onEnd = () => ((ended = true), push(undefined));
  input.setRawMode(true);
  input.on("data", onData);
  input.on("end", onEnd);
  input.resume();
  output.write("\x1b[?25l"); // hide the cursor while the list is up
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    input.off("data", onData);
    input.off("end", onEnd);
    input.setRawMode(false);
    input.pause();
    output.write("\x1b[?25h");
  };
  process.once("exit", close);
  return {
    next: () => (queue.length ? Promise.resolve(queue.shift()) : ended ? Promise.resolve(undefined) : new Promise((r) => (wake = r))),
    write: (s) => void output.write(s),
    size: () => ({ rows: output.rows || 24, cols: output.columns || 80 }),
    close,
  };
}
