// Photos chosen with "Add photos" on the owner's home page, on their way to the project's
// Photos & files tab (which shows them ready to upload). Kept here only for that one hop.
let waiting: { projectId: string; files: File[] } | null = null;

export function handOver(projectId: string, files: File[]) {
  waiting = { projectId, files };
}

/** The photos on their way to this project, if any (they stay until `received`). */
export const handedOver = (projectId: string): File[] => (waiting?.projectId === projectId ? waiting.files : []);

export function received(projectId: string) {
  if (waiting?.projectId === projectId) waiting = null;
}
