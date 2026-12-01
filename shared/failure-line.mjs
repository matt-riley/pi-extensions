// Pick a diagnostic, not the runner's summary that the process exited.
export function failureLine(text) {
  for (const line of text.matchAll(/[^\r\n]+/g)) {
    if (/\b(?:process completed with exit code|exited with (?:code|status))\b/i.test(line[0]))
      continue;
    const marker =
      /##\[error\]|\b(?:error(?:\s+[A-Z]+\d+)?|fatal|AssertionError):|^not ok\s+\d+/i.exec(line[0]);
    if (marker) return { text: line[0], offset: line.index + marker.index };
  }
  return null;
}
