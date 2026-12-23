export type DiffRow = { mine: string | null; theirs: string | null; same: boolean };

/** Two texts line by line, side by side. A line only one of them has sits across from a gap. */
export function lineDiff(mine: string, theirs: string): DiffRow[] {
  const a = mine.split('\n');
  const b = theirs.split('\n');
  // common[i][j]: how many lines a from i and b from j have in common, in order.
  const common = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      common[i]![j] =
        a[i] === b[j]
          ? common[i + 1]![j + 1]! + 1
          : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);

  const rows: DiffRow[] = [];
  let left: string[] = [];
  let right: string[] = [];
  const flush = () => {
    for (let k = 0; k < Math.max(left.length, right.length); k++)
      rows.push({ mine: left[k] ?? null, theirs: right[k] ?? null, same: false });
    left = [];
    right = [];
  };
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      flush();
      rows.push({ mine: a[i++]!, theirs: b[j++]!, same: true });
    } else if (j >= b.length || (i < a.length && common[i + 1]![j]! >= common[i]![j + 1]!))
      left.push(a[i++]!);
    else right.push(b[j++]!);
  }
  flush();
  return rows;
}
