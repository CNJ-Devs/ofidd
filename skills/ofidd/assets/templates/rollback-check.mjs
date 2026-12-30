export default function checkRollback({ base, head, files }) {
  // Default export (sync or async) receives repo-relative `files` and commit
  // refs (or null), and returns `{ required: boolean, reasons: string[] }`
  // (every reason must be a non-empty trimmed string; at least one when `required` is true).
  // if (files.some(file => file.startsWith('migrations/'))) {
  //   return { required: true, reasons: ['Database migration changed'] };
  // }
  return { required: false, reasons: [] };
}

// Optional deterministic check (sync or async) for required rollback.
// Return only `{ verified: boolean, reasons?: string[] }` with non-empty trimmed reasons.
// Omit this export when no check is available to keep the rollback floor high.
// export async function verifyRollback({ base, head, files }) {
//   return { verified: await recoveryTest({ base, head, files }) };
// }
