export function validateFindings(_doc: unknown): string[] {
  throw new Error("not implemented");
}

export function findingId(
  _producerName: string,
  _refIds: string[],
  _finding: string,
  _quote?: string | null,
): string {
  throw new Error("not implemented");
}

if (import.meta.main) {
  console.error("not implemented");
  process.exit(3);
}
