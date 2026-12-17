// The types a film sees of `helm-voice` (index.ts needs Node's types, which a film's tsconfig lacks).
import type { Speech } from "corte-video";

/**
 * The narration voice the user chose in Helm (`video.voice`): their cloned voice through OmniVoice,
 * or Kokoro. Cast the narrator with it and name no voice of your own:
 * `Narrator.toLayer(helmVoice())`.
 */
export declare function helmVoice(options?: {
	env?: Readonly<Record<string, string | undefined>>;
}): ReturnType<typeof Speech.cached<never, never, never, never>>;
