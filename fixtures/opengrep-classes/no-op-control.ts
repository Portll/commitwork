// Annotated fixture for manifests/opengrep-classes/no-op-control.yaml (TypeScript: typed parameters).

// ruleid: cw-no-op-control-js
export function sanitizeFilename(name: string): string {
  return name;
}

// mutation: cw-no-op-control-js
// ok: cw-no-op-control-js
export function sanitizeFilenameFixed(name: string): string {
  return name.replace(/[^\w.-]/g, '_');
}

// ruleid: cw-no-op-control-js
export function authenticateRequest(headers: Record<string, string>): boolean {
  return true;
}
