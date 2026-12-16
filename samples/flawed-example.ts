// A small utility module with deliberately planted issues.
//
// The `as any` cast is reported by the local AI-cheat rule (`ai-cheat/as-any`).
// The other issues — a hallucinated Array method, an off-by-one loop, an
// inverted condition, and a fetch that ignores the response status — are not
// caught by the local regex or AST checks. There are no hardcoded secrets and
// no repeated lines, so findings on those other issues come from the LLM layer.

export function deduplicate(items: number[]): number[] {
  // Hallucinated API: Array.prototype.removeDuplicates() does not exist.
  return (items as any).removeDuplicates();
}

export function sumRange(values: number[]): number {
  let total = 0;
  // Off-by-one: i <= length reads undefined on the final iteration.
  for (let i = 0; i <= values.length; i++) {
    total += values[i];
  }
  return total;
}

export function isAdult(age: number): boolean {
  // Inverted condition: returns true for minors.
  return age < 18;
}

export async function loadConfig(url: string): Promise<unknown> {
  const res = await fetch(url);
  // No status check: assumes success and parses the body regardless.
  return res.json();
}
