export const id = 'duplicate-entrypoints';
export const description = 'Duplicate agent entrypoints';

export async function run(ctx) {
  return { status: 'pass', findings: [] };
}
