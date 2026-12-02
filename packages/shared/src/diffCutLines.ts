export function cutLineNote(omittedCharacters: number): string {
  return ` …[${omittedCharacters.toLocaleString("en-US")} more characters]`;
}
