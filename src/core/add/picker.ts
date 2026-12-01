// The tick-box list behind `loadout add`: a pure state function, a renderer and a small loop over a terminal.
export interface Row { id: string; group: string; label: string; note?: string; warn?: string; on: boolean; children?: { id: string; label: string; on: boolean }[] }
export type Key = "up" | "down" | "space" | "right" | "left" | "all" | "enter" | "quit" | "yes";
export interface PickerState { rows: Row[]; cursor: number; open: string[]; done?: "apply" | "quit" }
export interface Tty { next(): Promise<string | undefined>; write(s: string): void; size(): { rows: number; cols: number }; close(): void }

export const newPicker = (rows: Row[]): PickerState => ({ rows: structuredClone(rows), cursor: 0, open: [] });

// The lines the cursor can stand on: rows, and the skills of opened plugins.
const targets = (s: PickerState) => s.rows.flatMap((row, r) => [{ r, c: -1 }, ...(s.open.includes(row.id) ? (row.children ?? []).map((_, c) => ({ r, c })) : [])]);

export function step(state: PickerState, key: Key): PickerState {
  const s: PickerState = { ...state, rows: structuredClone(state.rows), open: [...state.open] };
  const list = targets(s);
  const at = list[s.cursor];
  const row = at ? s.rows[at.r]! : undefined;
  if (key === "enter") s.done = "apply";
  else if (key === "quit") s.done = "quit";
  else if (key === "up") s.cursor = (s.cursor - 1 + list.length) % (list.length || 1);
  else if (key === "down") s.cursor = (s.cursor + 1) % (list.length || 1);
  else if (key === "all") {
    for (const r of s.rows) if (!r.warn) setAll(r, true);
  } else if (!at || !row) return s;
  else if (key === "space") {
    if (at.c < 0) setAll(row, !row.on);
    else {
      row.children![at.c]!.on = !row.children![at.c]!.on;
      row.on = row.children!.some((c) => c.on);
    }
  } else if (key === "right" && row.children && !s.open.includes(row.id)) s.open.push(row.id);
  else if (key === "left" && s.open.includes(row.id)) {
    s.open = s.open.filter((id) => id !== row.id);
    s.cursor = targets(s).findIndex((t) => t.r === at.r && t.c < 0);
  }
  return s;
}

function setAll(row: Row, on: boolean): void {
  row.on = on;
  for (const c of row.children ?? []) c.on = on;
}

const box = (row: Row) => (!row.on ? "[ ]" : row.children?.some((c) => !c.on) ? "[-]" : "[x]");

export function render(s: PickerState, size: { rows: number; cols: number }): string[] {
  const width = Math.max(10, size.cols - 1);
  const cut = (l: string) => (l.length > width ? `${l.slice(0, width - 1)}…` : l);
  const body: string[] = [];
  let current = 0;
  let n = 0;
  let group = "";
  const mark = () => {
    if (n === s.cursor) current = body.length;
    return n++ === s.cursor ? ">" : " ";
  };
  for (const row of s.rows) {
    if (row.group !== group) body.push((group = row.group));
    body.push(`${mark()} ${box(row)} ${row.label}${row.note ? `  ${row.note}` : ""}${row.warn ? `  ! ${row.warn}` : ""}`);
    if (s.open.includes(row.id)) for (const c of row.children ?? []) body.push(`${mark()}     ${c.on ? "[x]" : "[ ]"} ${c.label}`);
  }
  const room = Math.max(1, size.rows - 2);
  const from = Math.max(0, Math.min(current - Math.floor(room / 2), body.length - room));
  return ["space tick · → open · a all · enter confirm · q quit", ...body.slice(from, from + room)].map(cut);
}

const KEYS: Record<string, Key> = { "\x1b[A": "up", "\x1b[B": "down", "\x1b[C": "right", "\x1b[D": "left", "\x1bOA": "up", "\x1bOB": "down", "\x1bOC": "right", "\x1bOD": "left", k: "up", j: "down", " ": "space", "\r": "enter", "\n": "enter", q: "quit", "\x03": "quit", "\x04": "quit", a: "all", y: "yes", Y: "yes" };
export const decodeKey = (chunk: string): Key | undefined => KEYS[chunk];

// Redraws in place until enter or quit. A terminal that goes away counts as quit.
export async function pick(rows: Row[], tty: Tty): Promise<Row[] | undefined> {
  let state = newPicker(rows);
  let drawn = 0;
  const draw = () => {
    const lines = render(state, tty.size());
    tty.write(`${drawn ? `\x1b[${drawn}A` : ""}\r\x1b[0J${lines.join("\r\n")}\r\n`);
    drawn = lines.length;
  };
  draw();
  while (!state.done) {
    const chunk = await tty.next();
    if (chunk === undefined) return undefined;
    const key = decodeKey(chunk);
    if (!key) continue;
    state = step(state, key);
    draw();
  }
  return state.done === "apply" ? state.rows : undefined;
}
