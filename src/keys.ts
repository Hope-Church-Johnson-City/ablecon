// Musical keys written in song names, e.g. "How Great Thou Art (F)" or "Oceans (Bm)".

const LETTERS: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
// How each pitch class is usually spelled as a key name.
const MAJOR = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const MINOR = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B'];

const KEY = '([A-Ga-g])\\s*([#b♯♭]?)\\s*(minor|min|m)?';
// "(G)", or "(B-Db)" for a song that changes key: the key it starts in, then the key it ends in.
const SUFFIX = new RegExp(`\\s*\\(\\s*${KEY}(?:\\s*[-–—>→/]+\\s*${KEY})?\\s*\\)\\s*$`);

export interface MusicalKey {
  pitch: number; // 0 = C … 11 = B
  minor: boolean;
}

/** Split "Title (G)" into the title and its key. Names without a key are returned unchanged. */
export function splitKey(name: string): { title: string; key: MusicalKey | null; keyEnd?: MusicalKey } {
  const m = SUFFIX.exec(name);
  if (!m) return { title: name.trim(), key: null };
  const title = name.slice(0, m.index).trim();
  if (!title) return { title: name.trim(), key: null };
  const read = (letter: string, sign: string, minor: string | undefined): MusicalKey => {
    const accidental = sign === '#' || sign === '♯' ? 1 : sign === 'b' || sign === '♭' ? -1 : 0;
    return { pitch: (LETTERS[letter.toUpperCase()] + accidental + 12) % 12, minor: Boolean(minor) };
  };
  const key = read(m[1], m[2], m[3]);
  return m[4] ? { title, key, keyEnd: read(m[4], m[5], m[6]) } : { title, key };
}

/** "B", or "B-Db" for a song that changes key. */
export function keyLabel(key: MusicalKey, end?: MusicalKey): string {
  return end ? `${keyName(key)}-${keyName(end)}` : keyName(key);
}

/** A marker's name with its key moved: "Title (B-Db)" up 1 is "Title (C-D)". Null when it names no key. */
export function moveKeyInName(name: string, semitones: number): string | null {
  const { key, keyEnd } = splitKey(name);
  if (!key) return null;
  const label = keyLabel(transposeKey(key, semitones), keyEnd && transposeKey(keyEnd, semitones));
  return `${name.slice(0, SUFFIX.exec(name)!.index)} (${label})`;
}

export function keyName(key: MusicalKey): string {
  return key.minor ? `${MINOR[key.pitch]}m` : MAJOR[key.pitch];
}

export function transposeKey(key: MusicalKey, semitones: number): MusicalKey {
  return { pitch: (((key.pitch + semitones) % 12) + 12) % 12, minor: key.minor };
}
