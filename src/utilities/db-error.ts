/** Logs a thrown database error and maps it to the 500 envelope. `label` names the function that failed. */
export function dbError(label: string, message: string, error: unknown): { error: true; message: string; details: string; status: 500 } {
  console.error(`Error in ${label}:`, error)
  return { error: true, message, details: error instanceof Error ? error.message : String(error), status: 500 }
}
