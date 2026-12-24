import { describe, expect, it } from 'vitest'
import type { Decision } from '../src/answering/decision.js'
import { brandLinkAllowlist, findLinks, foreignLinkHosts, linkAllowlist, maxForeignLinkHosts, normalizeDomain, phoneDigits } from '../src/answering/links.js'
import { checkLinks } from '../src/answering/pipeline.js'
import { answeringSettingsSchema, storedSettings } from '../src/answering/settings.js'
import type { AnsweringSettings, StoredAnsweringSettings } from '../src/db/schema.js'

const brand = brandLinkAllowlist({ allowedLinkDomains: ['esempio.it'], allowedPhoneNumbers: ['+39 06 1234567'],
  replyContext: 'Scrivici a ordini@negozio-partner.it o prenota su https://prenota.altro.it/tavolo' },
[{ id: 'contatti', topic: 'contatti', body: 'Chiamaci al 02 7654321, dal lunedì al sabato.' }], 'meta')
const refused = (text: string) => foreignLinkHosts(text, brand)

describe('finding links in a draft', () => {
  it('finds URLs, www. forms and bare hosts in Italian copy, without the punctuation after them', () => {
    expect(findLinks('Trovi tutto su www.esempio.it/negozio. Oppure su https://shop.esempio.it/saldi!').map(link => link.kind === 'url' && link.host))
      .toEqual(['shop.esempio.it', 'esempio.it'])
    expect(findLinks('«Visita evil-pay.com/pagamento», grazie!')).toMatchObject([{ kind: 'url', value: 'evil-pay.com/pagamento', host: 'evil-pay.com' }])
    expect(findLinks('Guarda [qui](https://evil.example.org/x?y=1).')).toMatchObject([{ kind: 'url', value: 'https://evil.example.org/x?y=1', host: 'evil.example.org' }])
  })

  it('does not take dotted abbreviations, file names, times or plain e-mail addresses for links', () => {
    expect(findLinks('Gentile Sig.ra Rossi, la P.IVA è nel report.pdf. Apriamo alle 9.30, ecc. Orari:lun-ven ciao:) a presto')).toEqual([])
    expect(findLinks('Scrivi a info@altro.org per informazioni.')).toEqual([])
  })

  it('reads mailto: and tel: links and other clickable schemes', () => {
    expect(findLinks('mailto:x@altro.org?cc=y@esempio.it')).toMatchObject([{ kind: 'mailto',
      addresses: [{ address: 'x@altro.org', host: 'altro.org' }, { address: 'y@esempio.it', host: 'esempio.it' }] }])
    expect(findLinks('mailto:%22info@esempio.it%22@evil.com')).toMatchObject([{ kind: 'mailto',
      addresses: [{ address: 'info@esempio.it@evil.com', host: 'evil.com' }] }])
    expect(findLinks('Chiamaci: tel:+39 06 1234567 dalle 9.')).toMatchObject([{ kind: 'tel', value: 'tel:+39 06 1234567', digits: '39061234567' }])
    expect(findLinks('javascript:alert(1) whatsapp://send?phone=1').map(link => link.kind === 'scheme' && link.scheme)).toEqual(['javascript', 'whatsapp'])
  })

  it('compares hosts in lower-case ASCII, without www. or trailing dots, folding full-width forms', () => {
    expect(findLinks('https://Café.example/menu')).toMatchObject([{ host: 'xn--caf-dma.example' }])
    expect(findLinks('ＷＷＷ．ＥＳＥＭＰＩＯ．ＩＴ')).toMatchObject([{ host: 'esempio.it' }])
    expect(findLinks('https://esempio.it./chi-siamo')).toMatchObject([{ host: 'esempio.it' }])
    expect(findLinks('https://user@evil.com/')).toMatchObject([{ host: 'evil.com' }])
  })
})

describe('the link guard', () => {
  it('allows the brand\'s domains with their subdomains, the hosts its context links to, and the platform\'s own', () => {
    expect(refused('Trovi tutto su www.esempio.it/negozio e su https://shop.esempio.it/ (sconti!)')).toEqual([])
    expect(refused('Prenota su https://prenota.altro.it/sala')).toEqual([])
    expect(refused('Seguici su facebook.com/esempio e https://www.instagram.com/esempio/.')).toEqual([])
  })

  it('names the hosts that are not the brand\'s, once each, never a path or a query', () => {
    expect(refused('Prenota su https://altro.it/tavolo?token=segreto e su https://altro.it')).toEqual(['altro.it'])
    expect(refused('Guarda [qui](https://evil.example.org/x?y=1) e su esempio.it')).toEqual(['evil.example.org'])
    expect(refused('Visit https://café.example/menu')).toEqual(['xn--caf-dma.example'])
    expect(refused('https://esempio.it@evil.com/')).toEqual(['evil.com'])
  })

  it('never allows a shortened link, even when the brand lists the shortener', () => {
    const listed = linkAllowlist({ platform: null, domains: ['bit.ly', 'esempio.it'], phones: [], texts: [] })
    expect(foreignLinkHosts('Link: bit.ly/abc oppure https://t.co/xyz, https://tinyurl.com/x', listed)).toEqual(['t.co', 'tinyurl.com', 'bit.ly'])
  })

  it('checks what an allowed link carries in its query or fragment', () => {
    expect(refused('https://l.facebook.com/l.php?u=https%3A%2F%2Fevil.com%2F')).toEqual(['evil.com'])
    expect(refused('https://l.facebook.com/l.php?u=https%3A%2F%2Fesempio.it%2F%3Futm_source%3Dfacebook.com')).toEqual([])
    expect(refused('https://esempio.it/#ref=evil.net')).toEqual(['evil.net'])
    expect(refused('https://esempio.it/?ref=https%3A%2F%2Fevil%2Ecom%20%')).toEqual(['evil.com'])
  })

  it('allows a mailto: address on a brand domain or named in the context, and a tel: number that is the brand\'s', () => {
    expect(refused('Scrivi a mailto:info@esempio.it o mailto:ordini@negozio-partner.it')).toEqual([])
    expect(refused('mailto:x@altro.org?cc=y@esempio.it')).toEqual(['altro.org'])
    expect(refused('mailto:info@esempio.it?cc=x@evil.org&bcc=y@evil.net')).toEqual(['evil.org', 'evil.net'])
    expect(refused('mailto:info@esempio.it,x@evil.org')).toEqual(['evil.org'])
    expect(refused('mailto:?subject=ciao')).toEqual(['mailto:'])
    expect(refused('Chiama tel:+39061234567, tel:0039 06 1234567, tel:06-1234567 o tel:+39 02 7654321')).toEqual([])
    expect(refused('Chiama tel:3331112222')).toEqual(['tel:'])
    expect(refused('Chiama tel:112')).toEqual(['tel:'])
  })

  it('refuses a quoted local part on a foreign domain, also when percent-encoded or in the query', () => {
    expect(refused('mailto:%22info@esempio.it%22@evil.com')).toEqual(['evil.com'])
    expect(refused('mailto:%22info@esempio.it%22@evil.com?cc=%22x%22@altro.org')).toEqual(['evil.com', 'altro.org'])
    expect(refused('mailto:%22info%22@esempio.it')).toEqual([])
    expect(refused('mailto:%22ordini@negozio-partner.it%22@esempio.it')).toEqual([])
    expect(refused('mailto:x@esempio.it?cc=%22y%22@altro.org')).toEqual(['altro.org'])
    // The literal quotes end the link token; the foreign host still counts and the link is refused.
    expect(refused('mailto:"x"@evil.example')).toContain('evil.example')
    // An unbalanced quote hides the real domain: refused.
    expect(refused('mailto:%22info@esempio.it@evil.com')).toEqual(['mailto:'])
  })

  it('reads a mailto: query to its end even when a character only folds into a link-ending one', () => {
    for (const char of ['´', '¨', '＂', '＜', '＞', '｀']) {
      expect(refused(`mailto:info@esempio.it?subject=${char}&cc=x@evil.com`)).toEqual(['evil.com'])
      expect(refused(`mailto:info@esempio.it?subject=${char}&bcc=x@evil.com`)).toEqual(['evil.com'])
      expect(refused(`mailto:info@esempio.it?subject=ciao${char}`)).toEqual([])
    }
    for (const char of ['"', '<', '`']) {
      expect(refused(`mailto:info@esempio.it?subject="&cc=x@evil.com`.replace('"', char))).toEqual(['evil.com'])
      expect(refused(`mailto:info@esempio.it?subject="&to=x@evil.com`.replace('"', char))).toEqual(['evil.com'])
    }
  })

  it('reads the mailto fields after a quote, angle bracket or backtick, also one delimiter run after another', () => {
    for (const text of [
      'mailto:info@esempio.it?subject=""&cc=x@evil.com',
      'mailto:info@esempio.it?subject="ciao"&cc=x@evil.com',
      'mailto:info@esempio.it?subject="?cc=x@evil.com',
      'mailto:info@esempio.it?subject="&cc%3Dx@evil.com',
      'mailto:info@esempio.it?subject="&%63c=x@evil.com',
      'mailto:info@esempio.it?subject="&reply-to=x@evil.com',
      'mailto:info@esempio.it?subject="&body=https%3A%2F%2Fevil%2Ecom',
      'mailto:info@esempio.it?subject=`provato`&cc=x@evil.com',
      'mailto:info@esempio.it?subject=<oggetto>&bcc=x@evil.com',
    ]) expect(refused(text), text).toEqual(expect.arrayContaining(['evil.com']))
    expect(refused('mailto:info@esempio.it?subject="&cc="&bcc=x@evil.com')).toEqual(['mailto:', 'evil.com'])
    // A quoted attribute and a closed subject still end the link where the markup ends.
    expect(refused('<a href="mailto:info@esempio.it?subject=ciao">Domande?</a>')).toEqual([])
  })

  it('ends a link at a character that only folds into a link ending', () => {
    expect(refused('＂https://evil.com＂.esempio.it')).toEqual(['evil.com'])
    expect(refused('https://evil.com＜@esempio.it')).toEqual(['evil.com'])
    expect(refused('＜https://esempio.it/＞evil.com/phish')).toEqual(['evil.com'])
    expect(refused('＜https://esempio.it＞ciao')).toEqual([])
  })

  it('reads a mailto: query to its end, so an apostrophe in the subject cannot hide a foreign cc', () => {
    expect(refused("mailto:info@esempio.it?subject=l'ordine&cc=x@evil.com")).toEqual(['evil.com'])
    expect(refused("Scrivi a mailto:info@esempio.it?subject=l'ordine&body=ciao")).toEqual([])
    expect(refused("mailto:info@esempio.it?subject=l'ordine")).toEqual([])
    // Not links at all: a scheme needs a boundary before it, so a dash, dot or letter runs into it.
    expect(refused('-mailto:x@evil.com')).toEqual([])
    expect(refused('Ciao.mailto:x@evil.com')).toEqual([])
  })

  it('reads a mailto: link field by field, and refuses a recipient that is not exactly one address', () => {
    // Quotes in two different fields never form one quoted local part.
    expect(refused('mailto:info@esempio.it?subject=%22&cc=x@evil.com&body=%22@esempio.it')).toEqual(['evil.com'])
    expect(refused('mailto:info@esempio.it?subject=Offerta%20%22Natale%22')).toEqual([])
    // A URL in the body does not hide the fields after it.
    expect(refused('mailto:info@esempio.it?body=https://esempio.it/&cc=x@evil.com')).toEqual(['evil.com'])
    // Characters valid in a local part, also right before the @.
    for (const local of ['x+', 'x%3D', 'x%26', 'x%3F']) expect(refused(`mailto:info@esempio.it,${local}@evil.com`)).toEqual(['evil.com'])
    // Encoded characters IDNA folds or drops.
    for (const hidden of ['%E3%80%82', '%C2%AD.']) expect(refused(`mailto:info@esempio.it${hidden}evil.com`)).toEqual(['esempio.it.evil.com'])
    for (const list of ['info@esempio.it@evil.com', '%27info@esempio.it%27@evil.com', 'x(a@esempio.it)@evil.com', 'info@esempio.it,x@[203.0.113.5]',
      'info@esempio.it%20%3Cx%20@evil.com%3E']) expect(refused(`mailto:${list}`)).toEqual(['mailto:'])
  })

  it('does not vouch for unreadable recipients because the context has one', () => {
    const context = linkAllowlist({ platform: null, domains: ['esempio.it'], phones: [], texts: ['mailto:%22info@esempio.it?subject=%22Natale%22'] })
    expect(foreignLinkHosts('mailto:%22info@esempio.it@evil.com', context)).toEqual(['mailto:'])
  })

  it('refuses any other clickable scheme, and ignores plain e-mail addresses', () => {
    expect(refused('Clicca javascript:alert(1) o whatsapp://send?phone=1 o sms:+391234567')).toEqual(['javascript:', 'whatsapp:', 'sms:'])
    expect(refused('Scrivi a info@altro.org')).toEqual([])
  })

  it('allows only the channel\'s own platform', () => {
    const youtube = brandLinkAllowlist({ allowedLinkDomains: [], allowedPhoneNumbers: [], replyContext: '' }, [], 'youtube')
    expect(foreignLinkHosts('https://youtu.be/abc e https://www.youtube.com/watch?v=abc', youtube)).toEqual([])
    expect(foreignLinkHosts('https://www.facebook.com/esempio', youtube)).toEqual(['facebook.com'])
    expect(foreignLinkHosts('https://youtu.be/abc', brand)).toEqual(['youtu.be'])
  })

  it('keeps at most twenty hosts', () => {
    const text = Array.from({ length: 30 }, (_, index) => `https://host${index}.example.org`).join(' ')
    expect(foreignLinkHosts(text, brand)).toHaveLength(maxForeignLinkHosts)
  })
})

describe('the brand\'s domains and numbers in the settings', () => {
  it('normalises a domain and refuses what is not one', () => {
    expect(['https://www.Esempio.IT/shop', '*.esempio.it', ' WWW.esempio.it ', 'esempio.it.'].map(normalizeDomain)).toEqual(Array(4).fill('esempio.it'))
    expect(normalizeDomain('café.it')).toBe('xn--caf-dma.it')
    expect(['localhost', 'user@esempio.it', 'ftp://esempio.it', '1.2.3.4', ''].map(normalizeDomain)).toEqual(Array(5).fill(null))
    expect(phoneDigits('+39 (06) 123-4567')).toBe('39061234567')
    expect(phoneDigits('0039 06 1234567')).toBe('39061234567')
  })

  const valid = { enabled: true, drafts: true, kinds: { messages: true, comments: true }, decisionPrompt: 'Answer.', decisionThreshold: 0.9, voice: '',
    delaySeconds: 120, cases: [] }

  it('takes allowedLinkDomains and allowedPhoneNumbers, normalised, empty by default', () => {
    expect(answeringSettingsSchema.parse(valid)).toMatchObject({ allowedLinkDomains: [], allowedPhoneNumbers: [] })
    expect(answeringSettingsSchema.parse({ ...valid, allowedLinkDomains: ['https://www.Esempio.it/', 'esempio.it', 'shop.altro.it'],
      allowedPhoneNumbers: [' +39 06 1234567 '] })).toMatchObject({ allowedLinkDomains: ['esempio.it', 'shop.altro.it'], allowedPhoneNumbers: ['+39 06 1234567'] })
    expect(answeringSettingsSchema.safeParse({ ...valid, allowedLinkDomains: ['not a domain'] }).success).toBe(false)
    expect(answeringSettingsSchema.safeParse({ ...valid, allowedPhoneNumbers: ['call us'] }).success).toBe(false)
    expect(answeringSettingsSchema.safeParse({ ...valid, allowedPhoneNumbers: ['12345'] }).success).toBe(false)
  })

  it('reads settings stored before the lists existed as empty lists', () => {
    const old = answeringSettingsSchema.parse(valid) as StoredAnsweringSettings
    delete old.allowedLinkDomains
    delete old.allowedPhoneNumbers
    expect(storedSettings(old)).toMatchObject({ allowedLinkDomains: [], allowedPhoneNumbers: [] })
  })
})

describe('the link guard on a draft', () => {
  const settings = { ...answeringSettingsSchema.parse({ enabled: true, drafts: true, kinds: { messages: true, comments: true }, decisionPrompt: 'Answer.',
    decisionThreshold: 0.9, voice: '', delaySeconds: 120, cases: [], allowedLinkDomains: ['esempio.it'] }) } satisfies AnsweringSettings
  const candidate = { tenant: { organizationId: 'org', version: 1, settings, context: [], messagesEnabledAt: null, commentsEnabledAt: null,
    createdAt: new Date(), updatedAt: new Date() }, channel: { platform: 'meta' } } as unknown as Parameters<typeof checkLinks>[0]
  const decision = { outcome: 'auto', reason: 'above_threshold' } as Decision
  const drafted = (text: string | null, outcome: Decision['outcome'] = 'auto') => ({ decision: { ...decision, outcome },
    draft: text === null ? null : { text, model: 'm', output: { needsReply: true, reply: text, language: 'it', summary: '', flags: [] } }, flags: [], draftErrorCode: null })

  it('sends a cleared item with a foreign link to a person, and records the hosts on every draft', () => {
    expect(checkLinks(candidate, drafted('Prenota su https://altro.it/x?token=1'))).toMatchObject({ decision: { outcome: 'review', reason: 'guard_foreign_link' },
      foreignLinkHosts: ['altro.it'] })
    expect(checkLinks(candidate, drafted('Prenota su https://altro.it/x', 'review'))).toMatchObject({ decision: { outcome: 'review', reason: 'above_threshold' },
      foreignLinkHosts: ['altro.it'] })
    expect(checkLinks(candidate, drafted('Prenota su esempio.it/tavolo'))).toMatchObject({ decision: { outcome: 'auto' }, foreignLinkHosts: [] })
    expect(checkLinks(candidate, drafted(null))).toMatchObject({ decision: { outcome: 'auto' }, foreignLinkHosts: null })
  })
})
