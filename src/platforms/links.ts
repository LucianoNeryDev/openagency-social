// A bare domain is a link only with an ending people use in posts, so that "e.g." or "file.txt" is not.
const endings = 'com|net|org|it|eu|io|co|dev|app|me|tv|info|biz|shop|store|online|site|ly|gl|uk|de|fr|es|pt|nl|ch|at|us|ca|br|ai|news|blog|social'
const link = new RegExp(`(?<![\\p{L}\\p{N}_@./-])(?:https?://[^\\s<>"]+|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:${endings})(?![\\p{L}\\p{N}_-])(?:[/?#][^\\s<>"]*)?)`, 'giu')

/** A match without the punctuation that closes the sentence, or the bracket it stands in. */
export function trimEnd(value: string) {
  let end = value.length
  while (end > 0) {
    const last = value[end - 1]!
    if ('.,;:!?\'"…'.includes(last) || (last === ')' && !value.slice(0, end).includes('('))) end--
    else break
  }
  return value.slice(0, end)
}

/** The links of a text in their order, each where it starts, as written and as an address; `bottega.it` counts as one. */
export function linksIn(text: string) {
  return [...text.matchAll(link)].flatMap((match) => {
    const shown = trimEnd(match[0])
    const uri = /^https?:\/\//i.test(shown) ? shown : `https://${shown}`
    return URL.canParse(uri) ? [{ index: match.index, shown, uri }] : []
  })
}
