function isControlCharacter(character: string): boolean {
  const code = character.charCodeAt(0);
  return code <= 31 || code === 127;
}

export function hasControlCharacters(value: string): boolean {
  return [...value].some(isControlCharacter);
}

export function replaceControlCharacters(value: string): string {
  return [...value]
    .map((character) => isControlCharacter(character) ? " " : character)
    .join("");
}
