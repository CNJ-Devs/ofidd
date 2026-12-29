export const id = 'empty-placeholders';
export const description = 'Empty document placeholders';

export async function run(ctx) {
  return { status: 'pass', findings: [] };
}
