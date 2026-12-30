// All callers remove shared fixtures in finally blocks. Wait for every reader
// and writer to finish, including when a sibling has already failed.
export async function settleChecks(checks) {
  const results = await Promise.allSettled(checks);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  return results.map(result => result.value);
}
