// Cargo metadata may write warnings to stderr; packaging's command helper combines
// stdout and stderr, so find the JSON document instead of requiring it at byte zero.
export function parseCargoMetadata(output) {
  const start = output.indexOf('{');
  if (start < 0) throw new Error(`cargo metadata did not emit JSON: ${output.slice(-1000)}`);
  try {
    return JSON.parse(output.slice(start).trim());
  } catch (error) {
    throw new Error(`Could not parse cargo metadata JSON: ${error.message}; output tail: ${output.slice(-1000)}`);
  }
}
