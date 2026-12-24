export default function checkRollback({ base, head, files }) {
  // Default export (sync or async) receives repo-relative `files` and commit
  // refs (or null), and returns `{ required: boolean, reasons: string[] }`
  // (every reason must be a non-empty trimmed string; at least one when `required` is true).
  // if (files.some(file => file.startsWith('migrations/'))) {
  //   return { required: true, reasons: ['Database migration changed'] };
  // }
  return { required: false, reasons: [] };
}
