const MAX_LINES = 2000
const CONTEXT = 3

type Op = { sign: ' ' | '-' | '+'; line: string }

function diffOps(a: string[], b: string[]): Op[] {
  const width = b.length + 1
  const lcs = new Uint32Array((a.length + 1) * width)
  const at = (i: number, j: number) => lcs[i * width + j] ?? 0
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * width + j] =
        a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1))
    }
  }
  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ sign: ' ', line: a[i] ?? '' })
      i++
      j++
    } else if (j >= b.length || (i < a.length && at(i + 1, j) >= at(i, j + 1))) {
      ops.push({ sign: '-', line: a[i] ?? '' })
      i++
    } else {
      ops.push({ sign: '+', line: b[j] ?? '' })
      j++
    }
  }
  return ops
}

export function unifiedDiff(path: string, before: string, after: string): string {
  const a = before.split('\n')
  const b = after.split('\n')
  if (a.length > MAX_LINES || b.length > MAX_LINES) {
    return `${path}: ${a.length} lines on disk vs ${b.length} generated, diff omitted`
  }
  const ops = diffOps(a, b)
  const keep = ops.map(() => false)
  ops.forEach((op, index) => {
    if (op.sign === ' ') return
    for (
      let k = Math.max(0, index - CONTEXT);
      k <= Math.min(ops.length - 1, index + CONTEXT);
      k++
    ) {
      keep[k] = true
    }
  })
  const lines = [`--- a/${path} (on disk)`, `+++ b/${path} (kivo)`]
  let oldLine = 1
  let newLine = 1
  let index = 0
  while (index < ops.length) {
    if (!keep[index]) {
      const op = ops[index]
      if (op?.sign !== '+') oldLine++
      if (op?.sign !== '-') newLine++
      index++
      continue
    }
    const hunk: string[] = []
    const oldStart = oldLine
    const newStart = newLine
    while (index < ops.length && keep[index]) {
      const op = ops[index] as Op
      hunk.push(`${op.sign}${op.line}`)
      if (op.sign !== '+') oldLine++
      if (op.sign !== '-') newLine++
      index++
    }
    const oldCount = hunk.filter((line) => !line.startsWith('+')).length
    const newCount = hunk.filter((line) => !line.startsWith('-')).length
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...hunk)
  }
  return lines.join('\n')
}
