/**
 * Voice to sticky notes, using the browser's own speech recognition (Chrome, Edge, Safari).
 * Each sentence becomes one note, created like any other: synced to everyone and undoable.
 * Chrome sends the audio to its speech service; Mirro's servers never receive it.
 */

interface Result {
  isFinal: boolean;
  0: { transcript: string };
}
export interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: { resultIndex: number; results: ArrayLike<Result> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}
type Ctor = new () => Recognition;

export function speechRecognition(scope: object = globalThis): Ctor | null {
  const s = scope as { SpeechRecognition?: Ctor; webkitSpeechRecognition?: Ctor };
  return s.SpeechRecognition ?? s.webkitSpeechRecognition ?? null;
}

/** One spoken chunk to note texts. Saying "new note" or "next note" splits it. */
export function toNotes(transcript: string): string[] {
  return transcript
    .split(/\b(?:new|next) note\b/i)
    .map((s) => s.replace(/^[\s,.]+|[\s,]+$/g, ''))
    .filter(Boolean)
    .map((s) => s[0]!.toUpperCase() + s.slice(1));
}

export function createDictation(
  Speech: Ctor,
  addNote: (text: string) => void,
  onState: (listening: boolean, error?: string) => void,
) {
  let rec: Recognition | null = null;

  const stop = () => {
    const r = rec;
    rec = null;
    r?.stop();
    onState(false);
  };

  function start() {
    const r = new Speech();
    rec = r;
    r.lang = navigator.language || 'en-US';
    r.continuous = true;
    r.interimResults = false;
    r.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i]!;
        if (res.isFinal) toNotes(res[0].transcript).forEach(addNote);
      }
    };
    r.onerror = (e) => {
      if (e.error === 'no-speech') return; // a pause: onend restarts it
      rec = null;
      onState(
        false,
        e.error === 'not-allowed'
          ? 'Allow the microphone to dictate notes.'
          : `Voice input stopped (${e.error}).`,
      );
    };
    // the browser ends a session after a silence; carry on until the user stops it
    r.onend = () => {
      if (rec === r) start();
    };
    r.start();
    onState(true);
  }

  return { toggle: () => (rec ? stop() : start()), stop };
}
