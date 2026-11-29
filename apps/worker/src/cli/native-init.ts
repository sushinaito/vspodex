/** How the entrypoint initializes the native runtime for a command. The runtime keeps
 * its first initialization, so this is the one place that decides it: only serve
 * owns the corrections writer, and the auth identity commands may run while the
 * identity seed is closed. */
export function nativeInitMode(cmd: string): { identityRecovery: boolean; correctionsWriter: boolean } {
  return { identityRecovery: cmd === 'auth-identity-recover' || cmd === 'auth-identity-delete', correctionsWriter: cmd === 'serve' };
}
