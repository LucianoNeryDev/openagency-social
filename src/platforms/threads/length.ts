/** A text's length as Threads counts it: an emoji is as long as its UTF-8 bytes. */
export function threadsLength(text: string) {
  return Array.from(text).reduce((total, character) => total + (/\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}/u.test(character)
    ? Buffer.byteLength(character) : 1), 0)
}
